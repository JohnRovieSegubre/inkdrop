// Load environment (try project .env first)
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const projectEnv = path.join(__dirname, '.env');
if (fs.existsSync(projectEnv)) {
	try {
		require('dotenv').config({ path: projectEnv });
	} catch (e) {
		// ignore
	}
} else {
	try {
		require('dotenv').config();
	} catch (e) {}
}

// --- dependencies (CommonJS) ---
const express = require('express');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');
const { getPrinterConfig, checkPrinterReady, validatePrintJob, sendPrintJob } = require('./printer');
const { createStore } = require('./db');
const { parsePromoVouchers, formatPaymentReference, calculateAmountCents: computeAmountCents } = require('./lib/billing');
const {
	sanitizeOriginalName,
	hasPdfMagicBytes,
	hasHeifMagicBytes,
	isHeifMimeOrExt,
	isTiffMimeOrExt,
	LIBREOFFICE_EXTS,
	UNSUPPORTED_OFFICE_EXTS,
	RASTER_IMAGE_EXTS,
	isImageFile,
} = require('./lib/edgeStorage');
const {
	ConversionError,
	convertTextToPdf,
	convertDelimitedToPdf,
	convertMarkdownToPdf,
	convertTiffToPdf,
	convertOfficeToPdf,
} = require('./lib/converters');
const { renderReceiptHtml } = require('./lib/receiptTemplate');
const { securityHeadersMiddleware, requireAdminOrLocalhost } = require('./middleware/auth');
const { createRateLimiter } = require('./middleware/rateLimit');
const {
	generatePreviewToken,
	timingSafeTokenMatch,
	normalizeRotation,
	normalizeFitMode,
	normalizeOrientation,
	parsePageRange,
	renderPdfPagePreview,
	applyTier1EditsToPdf,
} = require('./preview');
const { collectTelemetry, createHeartbeatDispatcher } = require('./telemetry');

const MOCK_PAYMENTS = process.env.MOCK_PAYMENTS === 'true';
function hasRealStripeSecretKey() {
	const k = (process.env.STRIPE_SECRET_KEY || '').trim();
	return Boolean(k) && !k.includes('your_secret_key_here') && k !== 'missing_key';
}

function hasRealStripePublishableKey() {
	const k = (process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
	return Boolean(k) && !k.includes('your_publishable_key_here');
}

function parsePositiveInt(val, fallback) {
	const n = parseInt(val, 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parsePositiveFloat(val, fallback) {
	const n = parseFloat(val);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseTrustProxy(val) {
	const raw = String(val || '').trim().toLowerCase();
	if (!raw || raw === 'false' || raw === '0') return false;
	if (raw === 'true') return 1;
	const hops = parseInt(raw, 10);
	if (Number.isFinite(hops) && hops > 0) return hops;
	return raw;
}

if (MOCK_PAYMENTS && /^sk_live_/.test((process.env.STRIPE_SECRET_KEY || '').trim())) {
	console.error('Fatal: MOCK_PAYMENTS=true cannot be used with a live STRIPE_SECRET_KEY.');
	process.exit(1);
}
if (MOCK_PAYMENTS) {
	console.warn('Notice: MOCK_PAYMENTS=true — kiosk payments will run in local demo mode (no Stripe calls).');
} else if (!hasRealStripeSecretKey()) {
	console.warn('Warning: STRIPE_SECRET_KEY is missing or still a placeholder in .env — payment endpoints will fail until configured (or set MOCK_PAYMENTS=true for local testing).');
}
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'missing_key');
const STRIPE_WEBHOOK_SECRET = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();

// --- app & config setup ---
const app = express();
const trustProxySetting = parseTrustProxy(process.env.TRUST_PROXY);
if (trustProxySetting !== false) {
	app.set('trust proxy', trustProxySetting);
}

const PORT = parseInt(process.env.PORT || '3000', 10) || 3000;
const MAX_UPLOAD_MB = Math.max(1, parseInt(process.env.MAX_UPLOAD_MB || '25', 10) || 25);
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const JOB_TTL_MINUTES = Math.max(5, parseInt(process.env.JOB_TTL_MINUTES || '120', 10) || 120);
const JOB_TTL_MS = JOB_TTL_MINUTES * 60 * 1000;
const PAID_JOB_RETENTION_HOURS = Math.max(1, parsePositiveInt(process.env.PAID_JOB_RETENTION_HOURS, 24) || 24);
const PAID_JOB_RETENTION_MS = Math.max(JOB_TTL_MS, PAID_JOB_RETENTION_HOURS * 60 * 60 * 1000);
const PREAUTH_STALE_HOURS = Math.max(1, parsePositiveInt(process.env.PREAUTH_STALE_HOURS, 24) || 24);
const PREAUTH_STALE_MS = PREAUTH_STALE_HOURS * 60 * 60 * 1000;
const COGS_PER_PAGE_BW_CENTS = parsePositiveInt(process.env.COGS_PER_PAGE_BW_CENTS, 4);
const COGS_PER_PAGE_COLOR_CENTS = parsePositiveInt(process.env.COGS_PER_PAGE_COLOR_CENTS, 14);
const CRA_THRESHOLD_CENTS = 3000000; // CA$30,000 rolling 4-quarter small-supplier threshold
const ROLLING_4Q_MS = 365 * 24 * 60 * 60 * 1000;
const HEARTBEAT_WEBHOOK_URL = String(process.env.HEARTBEAT_WEBHOOK_URL || '').trim();
const HEARTBEAT_WEBHOOK_SECRET = String(process.env.HEARTBEAT_WEBHOOK_SECRET || '').trim();
const HEARTBEAT_INTERVAL_SEC = Math.max(30, parsePositiveInt(process.env.HEARTBEAT_INTERVAL_SECONDS, 300) || 300);
const HEARTBEAT_DEBOUNCE_SEC = Math.max(0, parsePositiveInt(process.env.HEARTBEAT_DEBOUNCE_SECONDS, 900));
const HEARTBEAT_LOW_TONER_PCT = Math.min(100, parsePositiveInt(process.env.HEARTBEAT_LOW_TONER_PCT, 15));
const HEARTBEAT_LOW_DISK_PCT = Math.min(100, parsePositiveInt(process.env.HEARTBEAT_LOW_DISK_PCT, 10));

function getConfiguredVouchers() {
	return parsePromoVouchers(process.env.PROMO_VOUCHERS);
}
const MIN_CHARGE_CENTS = Math.max(50, parsePositiveInt(process.env.MIN_CHARGE_CENTS, 109));
const CURRENCY = String(process.env.CURRENCY || 'cad').trim().toLowerCase() || 'cad';
const SUPPORT_CONTACT = String(process.env.SUPPORT_CONTACT || '').trim() || null;
if (!MOCK_PAYMENTS && !SUPPORT_CONTACT) {
	console.warn('Warning: SUPPORT_CONTACT is not set in .env while MOCK_PAYMENTS=false — customer receipts and payment errors will omit a venue support contact.');
}
const TAX_RATE_BPS = parsePositiveInt(process.env.TAX_RATE_BPS, 500);
const TAX_LABEL = String(process.env.TAX_LABEL || 'GST').trim() || 'GST';
const TAX_INCLUSIVE = process.env.TAX_INCLUSIVE === 'true';
const BUSINESS_TAX_ID = String(process.env.BUSINESS_TAX_ID || '').trim() || null;
const MAX_COPIES = 99;
const ALLOWED_PAPER_SIZES = new Set(['letter', 'legal']);

// Baseline security headers
app.use(securityHeadersMiddleware);

// Stripe webhook MUST use raw body BEFORE express.json() parses the payload
app.post('/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), (req, res) => {
	if (!STRIPE_WEBHOOK_SECRET) {
		return res.status(503).json({ error: 'Stripe webhook is not configured.' });
	}
	const sig = req.headers['stripe-signature'];
	if (!sig) {
		return res.status(400).json({ error: 'Missing Stripe-Signature header.' });
	}
	let event;
	try {
		event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
	} catch (err) {
		return res.status(400).json({ error: `Webhook signature verification failed: ${err.message}` });
	}

	const pi = event.data?.object;
	if (event.id && !store.recordStripeEventIfNew(event.id, event.type, pi?.id || null)) {
		return res.json({ received: true, duplicate: true });
	}
	const printCode = String(pi?.metadata?.printCode || '').trim();
	if (/^\d{6}$/.test(printCode) && pi?.id) {
		const codes = readCodes();
		const job = codes[printCode];
		if (job && job.paymentIntentId === pi.id) {
			if (event.type === 'payment_intent.amount_capturable_updated') {
				job.paymentAuthorized = true;
				job.paidAt = job.paidAt || Date.now();
				job.paymentReference = formatPaymentReference(pi.id);
				writeCodes(codes);
			} else if (event.type === 'payment_intent.succeeded') {
				job.paid = true;
				job.paymentAuthorized = false;
				job.paidAt = job.paidAt || Date.now();
				job.paymentReference = formatPaymentReference(pi.id);
				writeCodes(codes);
			} else if (event.type === 'payment_intent.canceled' || event.type === 'payment_intent.payment_failed') {
				job.paymentAuthorized = false;
				job.lastPaymentEvent = event.type;
				writeCodes(codes);
			}
		}
	}

	return res.json({ received: true, duplicate: false });
});

app.use(express.static(path.join(__dirname, 'public'), {
	setHeaders: (res, filePath) => {
		if (/\.(html|css)$/i.test(filePath)) {
			res.setHeader('Cache-Control', 'no-cache');
		}
	},
}));
app.use(express.json({ limit: '100kb' }));
app.use((err, req, res, next) => {
	if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
		return res.status(400).json({ error: 'Invalid JSON request body.' });
	}
	return next(err);
});

// storage and files under this server folder
const uploadsDir = process.env.INKDROP_UPLOADS_DIR
	? path.resolve(process.env.INKDROP_UPLOADS_DIR)
	: path.join(__dirname, 'secure_prints');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
const PRINT_CODES_FILE = process.env.INKDROP_CODES_FILE
	? path.resolve(process.env.INKDROP_CODES_FILE)
	: path.join(__dirname, 'print_codes.json');
const DELETION_AUDIT_FILE = process.env.INKDROP_AUDIT_LOG
	? path.resolve(process.env.INKDROP_AUDIT_LOG)
	: path.join(__dirname, 'deletion_audit.jsonl');
const PILOT_METRICS_FILE = process.env.INKDROP_METRICS_FILE
	? path.resolve(process.env.INKDROP_METRICS_FILE)
	: path.join(__dirname, 'pilot_metrics.jsonl');
const RECEIPTS_FILE = process.env.INKDROP_RECEIPTS_FILE
	? path.resolve(process.env.INKDROP_RECEIPTS_FILE)
	: path.join(__dirname, 'receipts.jsonl');
const DB_FILE = process.env.INKDROP_DB_FILE
	? path.resolve(process.env.INKDROP_DB_FILE)
	: (process.env.INKDROP_CODES_FILE
		? path.join(path.dirname(PRINT_CODES_FILE), 'inkdrop.sqlite')
		: path.join(__dirname, 'inkdrop.sqlite'));
const store = createStore({
	dbPath: DB_FILE,
	legacyJsonPath: process.env.INKDROP_CODES_FILE ? PRINT_CODES_FILE : (fs.existsSync(PRINT_CODES_FILE) ? PRINT_CODES_FILE : null),
});
const heartbeatDispatcher = createHeartbeatDispatcher({
	webhookUrl: HEARTBEAT_WEBHOOK_URL,
	webhookSecret: HEARTBEAT_WEBHOOK_SECRET,
	debounceMs: HEARTBEAT_DEBOUNCE_SEC * 1000,
});

function appendJsonLine(filePath, record) {
	try {
		fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
	} catch (e) {
		console.warn('Could not append log line:', e.message);
	}
}

function recordDeletionAudit(reason, meta = {}) {
	// Strictly non-PII: never log filenames, original names, IPs, or print codes
	const entry = {
		ts: new Date().toISOString(),
		event: 'file_deleted',
		reason,
	};
	if (typeof meta.bytes === 'number') entry.bytes = meta.bytes;
	if (typeof meta.ageMinutes === 'number') entry.ageMinutes = meta.ageMinutes;
	try { store.recordDeletionAuditRow(reason, meta); } catch (_) {}
	appendJsonLine(DELETION_AUDIT_FILE, entry);
}

function recordPilotMetric(entry) {
	// Strictly non-PII operational metrics for Option C pilot tracking
	appendJsonLine(PILOT_METRICS_FILE, {
		ts: new Date().toISOString(),
		...entry,
	});
}

function recordReceipt(entry) {
	// Strictly zero-PII itemized receipt (never stores filename, email, IP, or printCode)
	if (!entry || !entry.ref) return;
	appendJsonLine(RECEIPTS_FILE, {
		ts: new Date().toISOString(),
		ref: String(entry.ref).toUpperCase(),
		numPages: Number(entry.numPages) || 1,
		copies: Number(entry.copies) || 1,
		isColor: Boolean(entry.isColor),
		paperSize: String(entry.paperSize || 'letter').toLowerCase(),
		isDuplex: Boolean(entry.isDuplex),
		rawSubtotalCents: Number(entry.rawSubtotalCents ?? entry.subtotalCents) || 0,
		discountCents: Number(entry.discountCents) || 0,
		remainderWaivedCents: Number(entry.remainderWaivedCents) || 0,
		voucherCode: entry.voucherCode ? String(entry.voucherCode).toUpperCase() : null,
		subtotalCents: Number(entry.subtotalCents) || 0,
		taxCents: Number(entry.taxCents) || 0,
		totalCents: Number(entry.totalCents) || 0,
		taxLabel: String(entry.taxLabel || TAX_LABEL),
		taxRateBps: Number.isFinite(entry.taxRateBps) ? entry.taxRateBps : TAX_RATE_BPS,
		taxInclusive: Boolean(entry.taxInclusive),
		currency: String(entry.currency || CURRENCY).toLowerCase(),
		businessTaxId: entry.businessTaxId || null,
		supportContact: entry.supportContact || null,
		protocol: entry.protocol || 'simulate',
	});
}

function findReceiptByRef(ref) {
	const normalized = String(ref || '').trim().toUpperCase();
	if (!/^[A-Z0-9]{6}$/.test(normalized)) return null;
	const rows = readJsonLines(RECEIPTS_FILE);
	for (let i = rows.length - 1; i >= 0; i--) {
		if (rows[i] && String(rows[i].ref || '').toUpperCase() === normalized) {
			return rows[i];
		}
	}
	return null;
}

function readJsonLines(filePath) {
	try {
		if (!fs.existsSync(filePath)) return [];
		const raw = fs.readFileSync(filePath, 'utf8').trim();
		if (!raw) return [];
		return raw.split('\n').map((line) => JSON.parse(line));
	} catch (_) {
		return [];
	}
}

// pricing from env (stepped 1st-page pricing with safe NaN/invalid guards)
const pricing = {
	firstPageBw: parsePositiveInt(process.env.PRICE_FIRST_PAGE_BW, 109),
	firstPageColor: parsePositiveInt(process.env.PRICE_FIRST_PAGE_COLOR, 129),
	bw: parsePositiveInt(process.env.PRICE_PER_PAGE_BW, 25),
	color: parsePositiveInt(process.env.PRICE_PER_PAGE_COLOR, 50),
	legalMultiplier: parsePositiveFloat(process.env.PRICE_MULTIPLIER_LEGAL, 1.25),
	duplexDiscount: parsePositiveFloat(process.env.PRICE_DISCOUNT_DUPLEX, 0.95),
};

// multer memory storage with explicit file-size cap
const upload = multer({
	storage: multer.memoryStorage(),
	limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

// per-IP sliding-window rate limiters (from middleware/rateLimit.js)
const PREVIEW_RATE_WINDOW_MS = 15 * 60 * 1000;
const lookupLimiter = createRateLimiter(parseInt(process.env.LOOKUP_RATE_LIMIT || '20', 10) || 20);
const previewLimiter = createRateLimiter(parseInt(process.env.PREVIEW_RATE_LIMIT || '60', 10) || 60, PREVIEW_RATE_WINDOW_MS);
const unlockIpLimiter = createRateLimiter(20, 15 * 60 * 1000);
const unlockJobLimiter = createRateLimiter(5, 15 * 60 * 1000);
const replaceLimiter = createRateLimiter(20, 15 * 60 * 1000);
const uploadLimiter = createRateLimiter(parseInt(process.env.UPLOAD_RATE_LIMIT || '30', 10) || 30);
const paymentLimiter = createRateLimiter(parseInt(process.env.PAYMENT_RATE_LIMIT || '20', 10) || 20);
const adminLimiter = createRateLimiter(parseInt(process.env.ADMIN_RATE_LIMIT || '30', 10) || 30);

// helper: read/write jobs via crash-safe SQLite WAL store (with legacy JSON migration)
function readCodes() {
	return store.readAllJobs();
}

function writeCodes(codes) {
	store.writeAllJobs(codes);
}

function generateUniquePrintCode(codes) {
	for (let attempt = 0; attempt < 50; attempt++) {
		const code = crypto.randomInt(100000, 1000000).toString();
		if (!Object.prototype.hasOwnProperty.call(codes, code)) {
			return code;
		}
	}
	throw new Error('Could not generate a unique print code.');
}

function unlinkJobFile(job, reason = 'ttl_expired') {
	if (!job || !job.filename) return false;
	const fp = path.join(uploadsDir, path.basename(job.filename));
	try {
		if (fs.existsSync(fp)) {
			const stat = fs.statSync(fp);
			fs.unlinkSync(fp);
			const ageMinutes = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 60000));
			recordDeletionAudit(reason, { bytes: stat.size, ageMinutes });
			return true;
		}
	} catch (e) {
		console.warn('Could not delete expired file:', e.message);
	}
	return false;
}

function cleanupExpiredJobs() {
	lookupLimiter.prune();
	previewLimiter.prune();
	unlockIpLimiter.prune();
	unlockJobLimiter.prune();
	replaceLimiter.prune();
	uploadLimiter.prune();
	paymentLimiter.prune();
	adminLimiter.prune();
	const codes = readCodes();
	const now = Date.now();
	let changed = false;

	for (const [code, job] of Object.entries(codes)) {
		if (store.isPrintLocked(code)) continue;
		const createdAt = typeof job.createdAt === 'number' ? job.createdAt : 0;
		const isPaidUnprinted = (job.paid === true || job.paymentAuthorized === true) && job.printed !== true;
		const hasUnverifiedLivePi = !MOCK_PAYMENTS
			&& Boolean(job.paymentIntentId)
			&& !String(job.paymentIntentId).startsWith('pi_mock_')
			&& job.printed !== true;

		if (isPaidUnprinted || hasUnverifiedLivePi) {
			const anchorTs = typeof job.paidAt === 'number' && job.paidAt > 0 ? job.paidAt : createdAt;
			if (anchorTs > 0 && now - anchorTs <= PAID_JOB_RETENTION_MS) {
				if (createdAt > 0 && now - createdAt > JOB_TTL_MS && !job.expiredUnprinted) {
					job.expiredUnprinted = true;
					changed = true;
				}
				continue;
			}
			if (anchorTs > 0 && now - anchorTs > PAID_JOB_RETENTION_MS) {
				unlinkJobFile(job, 'paid_retention_expired');
				delete codes[code];
				changed = true;
			}
			continue;
		}

		if (createdAt > 0 && now - createdAt > JOB_TTL_MS) {
			unlinkJobFile(job, 'ttl_expired');
			delete codes[code];
			changed = true;
		}
	}

	if (changed) {
		writeCodes(codes);
	}

	// Orphan sweep: remove any unreferenced stale files left behind in uploadsDir
	const activeFiles = new Set(
		Object.values(codes)
			.map((j) => (j && j.filename ? path.basename(j.filename) : null))
			.filter(Boolean)
	);
	try {
		if (fs.existsSync(uploadsDir)) {
			for (const entry of fs.readdirSync(uploadsDir)) {
				if (activeFiles.has(entry)) continue;
				const fp = path.join(uploadsDir, entry);
				const stat = fs.statSync(fp);
				if (!stat.isFile()) continue;
				if (now - stat.mtimeMs > JOB_TTL_MS) {
					fs.unlinkSync(fp);
					recordDeletionAudit('orphan_sweep', {
						bytes: stat.size,
						ageMinutes: Math.max(0, Math.round((now - stat.mtimeMs) / 60000)),
					});
				}
			}
		}
	} catch (e) {
		console.warn('Orphan sweep warning:', e.message);
	}

	// Staging orphan sweep: remove crash-orphaned multer staging files older than 15 minutes
	const uploadStagingDir = path.join(uploadsDir, '.tmp');
	const STAGING_ORPHAN_MAX_MS = 15 * 60 * 1000;
	try {
		if (fs.existsSync(uploadStagingDir)) {
			for (const entry of fs.readdirSync(uploadStagingDir)) {
				const fp = path.join(uploadStagingDir, entry);
				const stat = fs.statSync(fp);
				if (!stat.isFile()) continue;
				if (now - stat.mtimeMs > STAGING_ORPHAN_MAX_MS) {
					fs.unlinkSync(fp);
					recordDeletionAudit('staging_orphan_sweep', {
						bytes: stat.size,
						ageMinutes: Math.max(0, Math.round((now - stat.mtimeMs) / 60000)),
					});
				}
			}
		}
	} catch (e) {
		console.warn('Staging orphan sweep warning:', e.message);
	}
}


// Helper: compute orientation-aware paper dimensions and centered draw box
function fitImageToPaper(width, height, paperSize = 'letter', marginPt = 16) {
	const safeW = Number(width) > 0 ? Number(width) : 612;
	const safeH = Number(height) > 0 ? Number(height) : 792;
	const normalizedPaper = String(paperSize || 'letter').toLowerCase() === 'legal' ? 'legal' : 'letter';
	let pageWidth = 612;
	let pageHeight = normalizedPaper === 'legal' ? 1008 : 792;
	const isLandscape = safeW > safeH;

	if (isLandscape) {
		[pageWidth, pageHeight] = [pageHeight, pageWidth];
	}

	const maxWidth = Math.max(1, pageWidth - marginPt * 2);
	const maxHeight = Math.max(1, pageHeight - marginPt * 2);
	const scale = Math.min(maxWidth / safeW, maxHeight / safeH, 1);
	const scaledWidth = Math.round(safeW * scale);
	const scaledHeight = Math.round(safeH * scale);
	const x = (pageWidth - scaledWidth) / 2;
	const y = (pageHeight - scaledHeight) / 2;

	return {
		pageWidth,
		pageHeight,
		scaledWidth,
		scaledHeight,
		x,
		y,
		orientation: isLandscape ? 'landscape' : 'portrait',
		paperSize: normalizedPaper,
	};
}

// Helper: convert image buffer to single-page orientation-aware PDF buffer
async function convertImageToPdf(imageBuffer, paperSize = 'letter') {
	const MAX_IMAGE_PIXELS = 40_000_000;
	const { data: pngBuffer, info } = await sharp(imageBuffer, { limitInputPixels: MAX_IMAGE_PIXELS })
		.rotate()
		.png()
		.toBuffer({ resolveWithObject: true });
	const width = info.width || 612;
	const height = info.height || 792;

	const fit = fitImageToPaper(width, height, paperSize, 16);
	const pdfDoc = await PDFDocument.create();
	const page = pdfDoc.addPage([fit.pageWidth, fit.pageHeight]);
	const pngImage = await pdfDoc.embedPng(pngBuffer);
	page.drawImage(pngImage, {
		x: fit.x,
		y: fit.y,
		width: fit.scaledWidth,
		height: fit.scaledHeight,
	});

	return await pdfDoc.save();
}

// Shared upload normalizer: validates magic bytes and converts supported formats to normalized PDF
async function normalizeUploadedFileToPdf(file) {
	const buffer = file.buffer;
	const mimetype = String(file.mimetype || '').toLowerCase().split(';')[0].trim();
	const ext = path.extname(String(file.originalname || '')).toLowerCase();

	const looksLikePdf = mimetype === 'application/pdf' || (mimetype === 'application/octet-stream' && ext === '.pdf');
	const looksLikeTiff = isTiffMimeOrExt(mimetype, ext);
	const looksLikeHeif = isHeifMimeOrExt(mimetype, ext);
	const looksLikeImage = !looksLikeTiff && (
		isImageFile(mimetype)
		|| looksLikeHeif
		|| (mimetype === 'application/octet-stream' && RASTER_IMAGE_EXTS.has(ext))
	);

	if (looksLikePdf) {
		if (!hasPdfMagicBytes(buffer)) {
			throw new ConversionError('Invalid PDF file header. Please upload a valid PDF document.', {
				statusCode: 400,
				errorCode: 'INVALID_FILE_HEADER',
			});
		}
		let numPages;
		let isEncryptedPdf = false;
		try {
			const pdfDoc = await PDFDocument.load(buffer);
			numPages = pdfDoc.getPageCount();
		} catch (pdfErr) {
			if (/encrypt/i.test(String(pdfErr?.message || ''))) {
				numPages = 0;
				isEncryptedPdf = true;
			} else {
				throw pdfErr;
			}
		}
		if (!isEncryptedPdf && (!Number.isInteger(numPages) || numPages < 1)) {
			throw new ConversionError('This PDF contains no printable pages.', {
				statusCode: 400,
				errorCode: 'INVALID_FILE_HEADER',
			});
		}
		return { pdfBuffer: buffer, numPages, isImage: false, isEncryptedPdf };
	}

	if (looksLikeTiff) {
		const { pdfBuffer, numPages } = await convertTiffToPdf(buffer);
		return { pdfBuffer, numPages, isImage: true, isEncryptedPdf: false };
	}

	if (looksLikeImage) {
		if (looksLikeHeif && !hasHeifMagicBytes(buffer)) {
			throw new ConversionError('Invalid HEIC/HEIF file header. Please upload a valid photo or export as JPG/PDF.', {
				statusCode: 400,
				errorCode: 'INVALID_FILE_HEADER',
			});
		}
		try {
			const pdfBuffer = Buffer.from(await convertImageToPdf(buffer));
			return { pdfBuffer, numPages: 1, isImage: true, isEncryptedPdf: false };
		} catch (imgErr) {
			if (looksLikeHeif) {
				throw new ConversionError(
					'This HEIC/HEIF photo uses a codec not yet available on this server. On iPhone, share or save it as JPG or PDF and re-upload.',
					{ statusCode: 415, errorCode: 'HEIF_CODEC_UNAVAILABLE' }
				);
			}
			throw imgErr;
		}
	}

	if (ext === '.csv' || (!ext && mimetype === 'text/csv')) {
		const { pdfBuffer, numPages } = await convertDelimitedToPdf(buffer, { delimiter: ',' });
		return { pdfBuffer, numPages, isImage: false, isEncryptedPdf: false };
	}

	if (ext === '.tsv' || (!ext && mimetype === 'text/tab-separated-values')) {
		const { pdfBuffer, numPages } = await convertDelimitedToPdf(buffer, { delimiter: '\t' });
		return { pdfBuffer, numPages, isImage: false, isEncryptedPdf: false };
	}

	if (ext === '.md' || (!ext && (mimetype === 'text/markdown' || mimetype === 'text/x-markdown'))) {
		const { pdfBuffer, numPages } = await convertMarkdownToPdf(buffer);
		return { pdfBuffer, numPages, isImage: false, isEncryptedPdf: false };
	}

	if (ext === '.txt' || (!ext && mimetype === 'text/plain')) {
		const { pdfBuffer, numPages } = await convertTextToPdf(buffer);
		return { pdfBuffer, numPages, isImage: false, isEncryptedPdf: false };
	}

	if (LIBREOFFICE_EXTS.has(ext)) {
		const { pdfBuffer, numPages } = await convertOfficeToPdf(buffer, ext);
		return { pdfBuffer, numPages, isImage: false, isEncryptedPdf: false };
	}

	if (UNSUPPORTED_OFFICE_EXTS.has(ext)) {
		throw new ConversionError(
			'Apple iWork files (.pages, .numbers, .key) are not converted directly. Please export as PDF and re-upload.',
			{ statusCode: 400, errorCode: 'UNSUPPORTED_OFFICE_FORMAT' }
		);
	}

	throw new ConversionError(
		'Unsupported file type. Upload a PDF, image (JPG, PNG, WebP, GIF, BMP, HEIC, TIFF), Office doc (DOCX, DOC, XLSX, XLS, PPTX, PPT, ODT, ODS, ODP, RTF), or text file (TXT, CSV, TSV, MD).',
		{ statusCode: 400, errorCode: 'UNSUPPORTED_FILE_TYPE' }
	);
}

// Helper: re-fit an image-generated PDF onto the requested paper size (e.g., Legal)
async function refitPdfForPaper(pdfBuffer, paperSize = 'legal', marginPt = 16) {
	const srcDoc = await PDFDocument.load(pdfBuffer);
	const outDoc = await PDFDocument.create();
	const srcPages = srcDoc.getPages();

	for (const srcPage of srcPages) {
		const { width, height } = srcPage.getSize();
		const fit = fitImageToPaper(width, height, paperSize, marginPt);
		const embedded = await outDoc.embedPage(srcPage);
		const outPage = outDoc.addPage([fit.pageWidth, fit.pageHeight]);
		outPage.drawPage(embedded, {
			x: fit.x,
			y: fit.y,
			width: fit.scaledWidth,
			height: fit.scaledHeight,
		});
	}

	return Buffer.from(await outDoc.save());
}

function calculateAmountCents(params) {
	return computeAmountCents(params, {
		pricing,
		minChargeCents: MIN_CHARGE_CENTS,
		taxRateBps: TAX_RATE_BPS,
		taxLabel: TAX_LABEL,
		taxInclusive: TAX_INCLUSIVE,
	});
}

// --- routes ---
// Helper: safely cancel a single unprinted, unlocked requires_capture PaymentIntent by 6-char paymentReference
async function voidPreAuthByRef(rawRef, { nowMs = Date.now(), stripeClient = stripe } = {}) {
	const ref = String(rawRef || '').trim().toUpperCase();
	if (!/^[A-Z0-9]{6}$/.test(ref)) {
		return { status: 400, body: { error: 'Invalid payment reference.' } };
	}
	const codes = readCodes();
	let matchedCode = null;
	let matchedJob = null;
	for (const [code, job] of Object.entries(codes)) {
		if (!job) continue;
		const jobRef = String(job.paymentReference || formatPaymentReference(job.paymentIntentId) || '').toUpperCase();
		if (jobRef === ref) {
			matchedCode = code;
			matchedJob = job;
			break;
		}
	}
	if (!matchedCode || !matchedJob) {
		return { status: 404, body: { error: 'No active job found for that payment reference.' } };
	}
	if (store.isPrintLocked(matchedCode)) {
		return { status: 409, body: { error: 'Job is currently printing and cannot be voided.' } };
	}
	if (matchedJob.printed === true) {
		return { status: 409, body: { error: 'Job has already printed. Issue post-capture refunds in the Stripe Dashboard.' } };
	}
	if (matchedJob.paid === true && !matchedJob.paymentAuthorized) {
		return { status: 409, body: { error: 'Payment is already captured. Issue post-capture refunds in the Stripe Dashboard.' } };
	}
	if (!matchedJob.paymentAuthorized || !matchedJob.paymentIntentId) {
		return { status: 400, body: { error: 'Job does not have an active uncaptured pre-authorization.' } };
	}
	const piId = String(matchedJob.paymentIntentId);
	if (piId.startsWith('pi_mock_') || piId.startsWith('pi_voucher_')) {
		return { status: 400, body: { error: 'Only live Stripe pre-authorizations can be voided.' } };
	}
	if (!stripeClient || !stripeClient.paymentIntents) {
		return { status: 503, body: { error: 'Stripe client is not available.' } };
	}

	const pi = await stripeClient.paymentIntents.retrieve(piId);
	if (!pi || pi.status !== 'requires_capture') {
		return {
			status: 409,
			body: {
				error: `PaymentIntent status is '${pi ? pi.status : 'unknown'}' (not requires_capture).`,
				stripeStatus: pi ? pi.status : null,
			},
		};
	}
	if (store.isPrintLocked(matchedCode)) {
		return { status: 409, body: { error: 'Job is currently printing and cannot be voided.' } };
	}

	await stripeClient.paymentIntents.cancel(piId);

	let voucherReleased = false;
	if (matchedJob.voucherCode && matchedJob.voucherReservationRef) {
		voucherReleased = store.releaseVoucherReservation(matchedJob.voucherCode, matchedJob.voucherReservationRef);
		matchedJob.voucherReservationRef = null;
	}
	const anchorTs = typeof matchedJob.paidAt === 'number' && matchedJob.paidAt > 0
		? matchedJob.paidAt
		: (typeof matchedJob.createdAt === 'number' ? matchedJob.createdAt : nowMs);
	matchedJob.paymentAuthorized = false;
	matchedJob.preauthVoidedAt = nowMs;
	matchedJob.lastPaymentEvent = 'preauth_admin_voided';
	store.upsertJob(matchedCode, matchedJob);

	recordDeletionAudit('preauth_admin_voided', {
		ageMinutes: Math.max(0, Math.round((nowMs - anchorTs) / 60000)),
	});
	recordPilotMetric({ outcome: 'preauth_voided' });

	return {
		status: 200,
		body: {
			voided: true,
			paymentReference: ref,
			voucherReleased,
		},
	};
}

// GET /admin -> pilot ops dashboard (zero-CDN static page; API calls enforce requireAdminOrLocalhost)
app.get('/admin', (req, res) => {
	res.setHeader('Cache-Control', 'no-store');
	const adminHtmlPath = path.join(__dirname, 'public', 'admin.html');
	if (!fs.existsSync(adminHtmlPath)) {
		return res.status(503).json({ error: 'Admin UI asset not found.' });
	}
	return res.sendFile(adminHtmlPath);
});

// GET /admin/jobs -> zero-PII active jobs, recent receipts, and voucher redemption summary
app.get('/admin/jobs', requireAdminOrLocalhost, (req, res) => {
	const now = Date.now();
	const codes = readCodes();
	const activeJobs = Object.entries(codes)
		.map(([code, job]) => {
			if (!job) return null;
			const paymentReference = job.paymentReference || formatPaymentReference(job.paymentIntentId) || null;
			const jobRef = paymentReference
				|| crypto.createHash('sha256').update(String(code)).digest('hex').slice(0, 8).toUpperCase();
			const piId = String(job.paymentIntentId || '');
			const isLocked = store.isPrintLocked(code, now);
			const canVoidPreAuth = Boolean(
				!job.printed
				&& !job.paid
				&& job.paymentAuthorized
				&& piId
				&& !piId.startsWith('pi_mock_')
				&& !piId.startsWith('pi_voucher_')
				&& !isLocked
				&& !job.preauthVoidedAt
			);
			const opts = job.printOptions || job.preferredOptions || {};
			const createdAt = typeof job.createdAt === 'number' ? job.createdAt : 0;
			const isColor = opts.color !== undefined
				? String(opts.color).toLowerCase() === 'color'
				: (opts.isColor === true || opts.isColor === 'true');
			const isDuplex = opts.duplex !== undefined
				? String(opts.duplex).toLowerCase() !== 'none'
				: (opts.isDuplex === true || opts.isDuplex === 'true');
			return {
				jobRef,
				paymentReference,
				numPages: Number(job.numPages) || 1,
				copies: Number(opts.copies) || 1,
				isColor,
				paperSize: String(opts.paperSize || '').toLowerCase() === 'legal' ? 'legal' : 'letter',
				isDuplex,
				createdAt,
				ageMinutes: createdAt > 0 ? Math.max(0, Math.round((now - createdAt) / 60000)) : 0,
				paid: Boolean(job.paid),
				paymentAuthorized: Boolean(job.paymentAuthorized),
				printed: Boolean(job.printed),
				locked: isLocked,
				expiredUnprinted: Boolean(job.expiredUnprinted),
				preauthVoidedAt: job.preauthVoidedAt || null,
				lastPaymentEvent: job.lastPaymentEvent || null,
				voucherCode: job.voucherCode || null,
				amountBreakdown: job.amountBreakdown || null,
				canVoidPreAuth,
			};
		})
		.filter(Boolean)
		.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

	const allReceipts = readJsonLines(RECEIPTS_FILE);
	const recentReceipts = allReceipts.slice(-25).reverse();

	const configuredVouchers = getConfiguredVouchers();
	const rawVouchers = store.listRedeemedVouchers();
	let redeemedCount = 0;
	let reservedCount = 0;
	let totalDiscountCents = 0;
	const redeemed = rawVouchers.map((r) => {
		const ref = String(r.paymentReference || '');
		const isReserved = /^(?:rsv_|res:)/i.test(ref);
		if (isReserved) {
			reservedCount += 1;
		} else {
			redeemedCount += 1;
			totalDiscountCents += Number(r.discountCents) || 0;
		}
		return {
			code: r.code,
			discountCents: Number(r.discountCents) || 0,
			paymentReference: isReserved ? null : (r.paymentReference || null),
			redeemedAt: r.redeemedAt,
			reserved: isReserved,
			status: isReserved ? 'reserved' : 'redeemed',
		};
	});

	return res.json({
		ts: new Date(now).toISOString(),
		activeJobs,
		recentReceipts,
		vouchers: {
			configuredCount: configuredVouchers.size,
			redeemedCount,
			reservedCount,
			totalDiscountCents,
			redeemed,
		},
	});
});

// POST /admin/jobs/:ref/void -> cancel an unprinted, unlocked requires_capture pre-auth
app.post('/admin/jobs/:ref/void', requireAdminOrLocalhost, async (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (adminLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many admin requests. Please wait a few minutes and try again.' });
	}
	adminLimiter.record(clientIp);
	try {
		const result = await voidPreAuthByRef(req.params.ref);
		return res.status(result.status).json(result.body);
	} catch (err) {
		console.error('Admin pre-auth void failed:', err.message);
		return res.status(502).json({ error: 'Failed to void pre-authorization via Stripe.' });
	}
});

// POST /admin/sweep-preauths -> manually trigger stuck pre-auth sweep
app.post('/admin/sweep-preauths', requireAdminOrLocalhost, async (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (adminLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many admin requests. Please wait a few minutes and try again.' });
	}
	adminLimiter.record(clientIp);
	if (MOCK_PAYMENTS || !hasRealStripeSecretKey()) {
		return res.json({ voided: 0, skipped: true, reason: 'MOCK_PAYMENTS is enabled or live Stripe key is not configured.' });
	}
	try {
		const result = await sweepStuckPreAuths();
		return res.json({ voided: result.voided, skipped: false });
	} catch (err) {
		console.error('Admin pre-auth sweep failed:', err.message);
		return res.status(502).json({ error: 'Pre-auth sweep failed.' });
	}
});

// GET /health -> lightweight uptime check
app.get('/health', (req, res) => {
	res.json({ ok: true, mockPayments: MOCK_PAYMENTS, printerMode: getPrinterConfig().mode, uptimeSec: Math.round(process.uptime()) });
});

// GET /metrics/pilot -> aggregated zero-PII pilot metrics, CRA CA$30K tracker & deletion audit counts
app.get('/metrics/pilot', requireAdminOrLocalhost, (req, res) => {
	const events = readJsonLines(PILOT_METRICS_FILE);
	const audits = readJsonLines(DELETION_AUDIT_FILE);
	const cutoffMs = Date.now() - ROLLING_4Q_MS;
	let uploadedJobs = 0;
	let completedJobs = 0;
	let failedJobs = 0;
	let preauthVoidedCount = 0;
	let mockJobsExcluded = 0;
	let totalPagesPrinted = 0;
	let grossSubtotalCents = 0;
	let totalTaxCents = 0;
	let grossTotalCents = 0;
	let colorJobs = 0;
	let duplexJobs = 0;
	let rolling4QGrossRevenueCents = 0;
	let estimatedStripeFeeCents = 0;
	let estimatedConsumablesCents = 0;

	for (const ev of events) {
		const evTs = ev && ev.ts ? Date.parse(ev.ts) : NaN;
		const inRolling4Q = Number.isFinite(evTs) ? evTs >= cutoffMs : true;
		if (ev.outcome === 'completed') {
			if (ev.mock === true) {
				mockJobsExcluded += 1;
				continue;
			}
			completedJobs += 1;
			const sheets = (Number(ev.numPages) || 0) * (Number(ev.copies) || 1);
			const sub = Number(ev.subtotalCents) || 0;
			const tax = Number(ev.taxCents) || 0;
			const tot = Number(ev.totalCents) || 0;
			totalPagesPrinted += sheets;
			grossSubtotalCents += sub;
			totalTaxCents += tax;
			grossTotalCents += tot;
			if (ev.isColor) colorJobs += 1;
			if (ev.isDuplex) duplexJobs += 1;
			if (inRolling4Q) {
				rolling4QGrossRevenueCents += sub;
				if (tot > 0) {
					estimatedStripeFeeCents += Math.round(tot * 0.029) + 30;
				}
				estimatedConsumablesCents += sheets * (ev.isColor ? COGS_PER_PAGE_COLOR_CENTS : COGS_PER_PAGE_BW_CENTS);
			}
		} else if (ev.outcome === 'failed') {
			failedJobs += 1;
		} else if (ev.outcome === 'preauth_voided') {
			preauthVoidedCount += 1;
		} else if (ev.outcome === 'uploaded') {
			if (ev.mock !== true) uploadedJobs += 1;
		}
	}

	const totalJobs = completedJobs + failedJobs;
	const uploadToPaidConversionRate = uploadedJobs > 0
		? Number(Math.min(1, completedJobs / uploadedJobs).toFixed(4))
		: 0;
	const craThresholdPct = Number(((rolling4QGrossRevenueCents / CRA_THRESHOLD_CENTS) * 100).toFixed(2));
	const craThresholdWarning = rolling4QGrossRevenueCents >= Math.round(CRA_THRESHOLD_CENTS * 0.8);
	const craThresholdAlert = rolling4QGrossRevenueCents >= CRA_THRESHOLD_CENTS;
	const estimatedNetContributionCents = rolling4QGrossRevenueCents - estimatedStripeFeeCents - estimatedConsumablesCents;
	const deletionByReason = {};
	for (const a of audits) {
		const reason = String(a.reason || 'unknown');
		deletionByReason[reason] = (deletionByReason[reason] || 0) + 1;
	}

	res.json({
		totalJobs,
		uploadedJobs,
		uploadToPaidConversionRate,
		completedJobs,
		failedJobs,
		preauthVoidedCount,
		mockJobsExcluded,
		failureRate: totalJobs > 0 ? Number((failedJobs / totalJobs).toFixed(4)) : 0,
		totalPagesPrinted,
		grossSubtotalCents,
		totalTaxCents,
		grossTotalCents,
		taxLabel: TAX_LABEL,
		taxInclusive: TAX_INCLUSIVE,
		avgTicketCents: completedJobs > 0 ? Math.round(grossTotalCents / completedJobs) : 0,
		colorShare: completedJobs > 0 ? Number((colorJobs / completedJobs).toFixed(4)) : 0,
		duplexShare: completedJobs > 0 ? Number((duplexJobs / completedJobs).toFixed(4)) : 0,
		craTracker: {
			thresholdCents: CRA_THRESHOLD_CENTS,
			rolling4QGrossRevenueCents,
			thresholdPct: craThresholdPct,
			warning80Pct: craThresholdWarning,
			thresholdExceeded: craThresholdAlert,
			actionNote: craThresholdAlert
				? 'CRA CA$30,000 small-supplier threshold exceeded — register for GST/HST within 29 days and verify with a Canadian CPA.'
				: craThresholdWarning
					? 'Approaching 80% of CRA CA$30,000 small-supplier threshold — prepare GST/HST registration.'
					: 'Below CRA CA$30,000 rolling 4-quarter threshold.',
		},
		marginEstimate: {
			rolling4QGrossSubtotalCents: rolling4QGrossRevenueCents,
			estimatedStripeFeeCents,
			estimatedConsumablesCents,
			estimatedNetContributionCents,
			costAssumptions: {
				stripeFeeModel: '2.9% of gross charged + 30 cents per completed job (CAD standard)',
				cogsPerPageBwCents: COGS_PER_PAGE_BW_CENTS,
				cogsPerPageColorCents: COGS_PER_PAGE_COLOR_CENTS,
			},
			reconciliationNote: 'Estimates only — reconcile against actual Stripe balance transactions and supplier invoices before CRA tax filings.',
		},
		currency: CURRENCY,
		deletionEvents: audits.length,
		deletionByReason,
	});
});

// GET /receipt/:ref -> zero-PII itemized GST/HST receipt (HTML printable, or ?format=json)
app.get('/receipt/:ref', (req, res) => {
	const ref = String(req.params.ref || '').trim().toUpperCase();
	if (!/^[A-Z0-9]{6}$/.test(ref)) {
		return res.status(400).json({ error: 'Invalid receipt reference.' });
	}
	const receipt = findReceiptByRef(ref);
	if (!receipt) {
		return res.status(404).json({ error: 'Receipt not found.' });
	}
	if (req.query.format === 'json') {
		return res.json(receipt);
	}
	const html = renderReceiptHtml(receipt);
	res.setHeader('Cache-Control', 'no-store');
	return res.type('html').send(html);
});

// GET /telemetry -> live zero-PII printer supply, disk & uptime snapshot
app.get('/telemetry', requireAdminOrLocalhost, async (req, res) => {
	const snapshot = await collectTelemetry({
		checkPrinterReadyFn: () => checkPrinterReady(),
		uploadsDir,
		lowTonerPct: HEARTBEAT_LOW_TONER_PCT,
		lowDiskPct: HEARTBEAT_LOW_DISK_PCT,
	});
	res.status(snapshot.status === 'ok' ? 200 : 503).json(snapshot);
});

// POST /voucher/validate -> check single-use promo code and preview discounted GST/total
app.post('/voucher/validate', (req, res) => {
	const code = String(req.body?.voucherCode || '').trim().toUpperCase();
	if (!code) return res.status(400).json({ error: 'Please enter a promo code.' });
	const vouchers = getConfiguredVouchers();
	const voucher = vouchers.get(code);
	if (!voucher) return res.status(404).json({ error: 'Invalid promo code.' });
	if (store.isVoucherRedeemed(code)) {
		return res.status(409).json({ error: 'This single-use promo code has already been redeemed.' });
	}
	const numPages = Math.max(1, parseInt(req.body?.numPages, 10) || 1);
	const copies = Math.min(MAX_COPIES, Math.max(1, parseInt(req.body?.copies, 10) || 1));
	const isColor = req.body?.isColor === true;
	const paperSize = String(req.body?.paperSize || 'letter').toLowerCase() === 'legal' ? 'legal' : 'letter';
	const isDuplex = req.body?.isDuplex === true;
	const breakdown = calculateAmountCents({ numPages, copies, isColor, paperSize, isDuplex, voucher });
	return res.json({
		valid: true,
		voucherCode: voucher.code,
		voucherType: voucher.type,
		voucherValue: voucher.value,
		...breakdown,
	});
});

// GET /printer/status -> check cabinet printer readiness (IPP Get-Printer-Attributes or simulate/pjl status)
app.get('/printer/status', async (req, res) => {
	try {
		const status = await checkPrinterReady();
		res.status(status.ready ? 200 : 503).json(status);
	} catch (err) {
		console.error('Printer status check failed:', err.message);
		res.status(503).json({ ready: false, mode: getPrinterConfig().mode, error: err.message });
	}
});

// GET /config -> publishable key + stepped pricing + tax + retention/support metadata for upload & kiosk
app.get('/config', (req, res) => {
	res.json({
		publishableKey: hasRealStripePublishableKey() ? process.env.STRIPE_PUBLISHABLE_KEY.trim() : null,
		mockPayments: MOCK_PAYMENTS,
		maxUploadMb: MAX_UPLOAD_MB,
		jobTtlMinutes: JOB_TTL_MINUTES,
		supportContact: SUPPORT_CONTACT,
		vouchersEnabled: getConfiguredVouchers().size > 0,
		pricing: {
			firstPageBw: pricing.firstPageBw,
			firstPageColor: pricing.firstPageColor,
			bw: pricing.bw,
			color: pricing.color,
			legalMultiplier: pricing.legalMultiplier,
			duplexDiscount: pricing.duplexDiscount,
			minChargeCents: MIN_CHARGE_CENTS,
			minChargeDollars: Number((MIN_CHARGE_CENTS / 100).toFixed(2)),
			currency: CURRENCY,
			taxRateBps: TAX_RATE_BPS,
			taxLabel: TAX_LABEL,
			taxInclusive: TAX_INCLUSIVE,
			businessTaxId: BUSINESS_TAX_ID,
		},
	});
});

// POST /upload -> store file, count pages, return printCode & numPages (no payment)
// Wave 1 Print Controls helpers (locked API contract v2)
function normalizeScaleMode(raw, legacyFitMode) {
	const v = String(raw ?? legacyFitMode ?? '').trim().toLowerCase();
	return v === 'actual_size' ? 'actual_size' : 'fit';
}

function normalizeDuplexEdge(raw) {
	return String(raw ?? '').trim().toLowerCase() === 'short_edge' ? 'short_edge' : 'long_edge';
}

function validatePageRotations(raw, totalPages) {
	if (raw === undefined || raw === null || raw === '') {
		return { valid: true, normalized: {} };
	}
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		return { valid: false, error: 'pageRotations must be a plain object mapping page numbers to 0, 90, 180, or 270.' };
	}
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null) {
		return { valid: false, error: 'pageRotations must be a plain object.' };
	}
	const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
	const allowedAngles = new Set([0, 90, 180, 270]);
	const total = Math.max(1, Number(totalPages) || 1);
	const normalized = {};
	for (const key of Object.getOwnPropertyNames(raw)) {
		if (forbidden.has(key)) {
			return { valid: false, error: 'Invalid pageRotations key.' };
		}
		if (!/^[1-9]\d*$/.test(key)) {
			return { valid: false, error: `Invalid page number "${key}" in pageRotations.` };
		}
		const pageNum = Number(key);
		if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > total) {
			return { valid: false, error: `Page ${key} in pageRotations is out of range (1-${total}).` };
		}
		const angle = raw[key];
		if (typeof angle !== 'number' || !Number.isInteger(angle) || !allowedAngles.has(angle)) {
			return { valid: false, error: `Rotation angle for page ${key} must be 0, 90, 180, or 270.` };
		}
		if (angle !== 0) normalized[key] = angle;
	}
	return { valid: true, normalized };
}

function buildStripeIdempotencyKey({ code, copies, isColor, paperSize, isDuplex, duplexEdge, totalCents, piAttempt, tier1Edits }) {
	const digest = crypto
		.createHash('sha256')
		.update(JSON.stringify({
			pageRange: tier1Edits?.pageRange || 'all',
			rotationDeg: tier1Edits?.rotationDeg || 0,
			pageRotations: tier1Edits?.pageRotations || {},
			scaleMode: tier1Edits?.scaleMode || 'fit',
			orientation: tier1Edits?.orientation || 'auto',
			duplexEdge: duplexEdge || 'long_edge',
		}))
		.digest('hex')
		.slice(0, 12);
	return `inkdrop:${code}:${copies}:${isColor}:${paperSize}:${isDuplex}:${totalCents}:${piAttempt}:${digest}`.slice(0, 255);
}

function getMutatingPreviewToken(req) {
	const headerTok = String(req.headers['x-preview-token'] || req.headers['x-inkdrop-preview-token'] || '').trim();
	const bodyTok = String(req.body?.previewToken || '').trim();
	return headerTok || bodyTok;
}

function isJobBlockedFromMutation(printCode, job) {
	return Boolean(job?.paid || job?.paymentAuthorized || store.isPrintLocked(printCode));
}

function decryptPdfBufferInMemory(srcPath, password) {
	return new Promise((resolve, reject) => {
		if (typeof password !== 'string' || !password || /[\r\n]/.test(password)) {
			return reject(new Error('PDF_PASSWORD_INVALID'));
		}
		const maxBytes = Math.max(MAX_UPLOAD_MB, 30) * 1024 * 1024;
		const child = spawn('qpdf', ['--decrypt', '--password-file=-', srcPath, '-'], {
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		const chunks = [];
		let totalBytes = 0;
		let settled = false;
		const finish = (err, buf) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (err) return reject(err);
			return resolve(buf);
		};
		const timer = setTimeout(() => {
			child.kill('SIGKILL');
			finish(new Error('PDF_PASSWORD_INVALID'));
		}, 10000);
		child.stdout.on('data', (chunk) => {
			totalBytes += chunk.length;
			if (totalBytes > maxBytes) {
				child.kill('SIGKILL');
				return finish(new Error('PDF_PASSWORD_INVALID'));
			}
			chunks.push(chunk);
		});
		child.stdin.on('error', () => {});
		child.on('error', () => finish(new Error('PDF_PASSWORD_INVALID')));
		child.on('close', (code) => {
			if (code !== 0) return finish(new Error('PDF_PASSWORD_INVALID'));
			const out = Buffer.concat(chunks);
			if (!out.length || !hasPdfMagicBytes(out)) {
				return finish(new Error('PDF_PASSWORD_INVALID'));
			}
			return finish(null, out);
		});
		child.stdin.end(`${password}\n`);
	});
}

async function applyPerPageRotationsToPdf(pdfBuffer, pageRotations, selectedPages) {
	if (!pageRotations || typeof pageRotations !== 'object' || Object.keys(pageRotations).length === 0) {
		return pdfBuffer;
	}
	const { degrees } = require('pdf-lib');
	const doc = await PDFDocument.load(pdfBuffer);
	const pages = doc.getPages();
	for (let i = 0; i < pages.length; i += 1) {
		const origPageNum = Array.isArray(selectedPages) ? selectedPages[i] : (i + 1);
		const delta = Number(pageRotations[String(origPageNum)] || 0);
		if (delta) {
			const current = pages[i].getRotation().angle || 0;
			pages[i].setRotation(degrees((current + delta) % 360));
		}
	}
	return Buffer.from(await doc.save());
}

app.post('/upload', (req, res, next) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (uploadLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many uploads. Please wait a few minutes and try again.' });
	}
	uploadLimiter.record(clientIp);
	return next();
}, (req, res, next) => {
	upload.single('file')(req, res, (err) => {
		if (!err) return next();
		if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
			return res.status(413).json({ error: `File is too large. Maximum allowed size is ${MAX_UPLOAD_MB} MB.` });
		}
		return res.status(400).json({ error: err.message || 'Upload failed.' });
	});
}, async (req, res) => {
	if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
	if (!req.file.buffer || req.file.buffer.length === 0) {
		return res.status(400).json({ error: 'Uploaded file is empty.' });
	}

	let writtenFilePath = null;
	try {
		const { pdfBuffer, numPages, isImage, isEncryptedPdf } = await normalizeUploadedFileToPdf(req.file);

		const codes = readCodes();
		const printCode = generateUniquePrintCode(codes);
		const uniqueFilename = `${Date.now()}-${printCode}.pdf`;
		const originalName = sanitizeOriginalName(req.file.originalname, uniqueFilename);
		writtenFilePath = path.join(uploadsDir, uniqueFilename);
		fs.writeFileSync(writtenFilePath, pdfBuffer);

		const previewToken = generatePreviewToken();
		const rawPrefCopies = parseInt(req.body?.preferredCopies, 10);
		const prefCopies = Number.isInteger(rawPrefCopies) && rawPrefCopies >= 1 && rawPrefCopies <= 99 ? rawPrefCopies : null;
		const prefColor = req.body?.preferredColor === 'color' || req.body?.preferredColor === 'true'
			? true
			: (req.body?.preferredColor === 'bw' || req.body?.preferredColor === 'false' ? false : null);
		const prefPaper = String(req.body?.preferredPaper || '').toLowerCase() === 'legal'
			? 'legal'
			: (String(req.body?.preferredPaper || '').toLowerCase() === 'letter' ? 'letter' : null);
		const prefDuplex = req.body?.preferredDuplex === 'true' || req.body?.preferredDuplex === true
			? (numPages > 1)
			: (req.body?.preferredDuplex === 'false' || req.body?.preferredDuplex === false ? false : null);
		const preferredOptions = (prefCopies !== null || prefColor !== null || prefPaper !== null || prefDuplex !== null)
			? {
				copies: prefCopies ?? 1,
				isColor: prefColor ?? false,
				paperSize: prefPaper ?? 'letter',
				isDuplex: prefDuplex ?? false,
			}
			: null;

		codes[printCode] = {
			filename: uniqueFilename,
			originalName,
			numPages,
			isImage,
			...(isEncryptedPdf ? { encrypted: true } : {}),
			previewToken,
			...(preferredOptions ? { preferredOptions } : {}),
			createdAt: Date.now(),
		};
		writeCodes(codes);
		recordPilotMetric({
			outcome: 'uploaded',
			numPages,
			isImage,
			mock: MOCK_PAYMENTS,
		});

		res.json({ printCode, numPages, originalName, isImage, encrypted: isEncryptedPdf, previewToken });
	} catch (err) {
		if (writtenFilePath) {
			try { if (fs.existsSync(writtenFilePath)) fs.unlinkSync(writtenFilePath); } catch (_) {}
		}
		if (err instanceof ConversionError) {
			return res.status(err.statusCode).json({ error: err.message, errorCode: err.errorCode });
		}
		console.error('Error processing upload:', err?.message || 'conversion failed');
		return res.status(500).json({ error: 'Failed to process file. Ensure it is a valid, uncorrupted document or image.' });
	}
});


// POST /job/:code/unlock -> in-memory password unlock (never logs/persists password)
app.post('/job/:code/unlock', async (req, res) => {
	const rawCode = String(req.params.code || '').trim();
	if (!/^\d{6}$/.test(rawCode)) {
		return res.status(400).json({ error: 'Invalid print code.' });
	}
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (unlockIpLimiter.isLimited(clientIp) || unlockJobLimiter.isLimited(rawCode)) {
		return res.status(429).json({
			error: 'Too many unlock attempts. Please wait before trying again.',
			errorCode: 'UNLOCK_RATE_LIMITED',
		});
	}

	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) {
		return res.status(404).json({ error: 'Print job not found or expired.' });
	}
	const providedToken = getMutatingPreviewToken(req);
	if (!timingSafeTokenMatch(job.previewToken, providedToken)) {
		return res.status(403).json({
			error: 'Invalid or missing preview token.',
			errorCode: 'PREVIEW_TOKEN_INVALID',
		});
	}
	if (!job.encrypted) {
		return res.json({ printCode: rawCode, numPages: job.numPages, encrypted: false });
	}

	const password = typeof req.body?.password === 'string' ? req.body.password : '';
	if (!password || password.length > 256) {
		unlockIpLimiter.record(clientIp);
		unlockJobLimiter.record(rawCode);
		return res.status(422).json({
			error: 'Incorrect PDF password. Please try again.',
			errorCode: 'PDF_PASSWORD_INVALID',
		});
	}

	const filePath = path.join(uploadsDir, path.basename(job.filename || ''));
	if (!fs.existsSync(filePath)) {
		return res.status(404).json({ error: 'Print file is no longer available.' });
	}

	try {
		const unlockedBuf = await decryptPdfBufferInMemory(filePath, password);
		const pdfDoc = await PDFDocument.load(unlockedBuf);
		const numPages = pdfDoc.getPageCount();
		if (!Number.isInteger(numPages) || numPages < 1) {
			return res.status(422).json({ error: 'Could not unlock PDF.', errorCode: 'PDF_PASSWORD_INVALID' });
		}
		fs.writeFileSync(filePath, unlockedBuf);
		const latestCodes = readCodes();
		if (!latestCodes[rawCode]) {
			try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}
			return res.status(404).json({ error: 'Print job expired or was removed.' });
		}
		latestCodes[rawCode].encrypted = false;
		latestCodes[rawCode].numPages = numPages;
		writeCodes(latestCodes);
		return res.json({ printCode: rawCode, numPages, encrypted: false });
	} catch (_) {
		unlockIpLimiter.record(clientIp);
		unlockJobLimiter.record(rawCode);
		return res.status(422).json({
			error: 'Incorrect PDF password. Please try again.',
			errorCode: 'PDF_PASSWORD_INVALID',
		});
	}
});

// POST /job/:code/replace -> replace uploaded file in place while preserving printCode & previewToken
app.post('/job/:code/replace', (req, res, next) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (replaceLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many file replacements. Please wait and try again.' });
	}
	replaceLimiter.record(clientIp);
	return next();
}, (req, res, next) => {
	upload.single('file')(req, res, (err) => {
		if (!err) return next();
		if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
			return res.status(413).json({ error: `File is too large. Maximum allowed size is ${MAX_UPLOAD_MB} MB.` });
		}
		return res.status(400).json({ error: err.message || 'Replace failed.' });
	});
}, async (req, res) => {
	const rawCode = String(req.params.code || '').trim();
	if (!/^\d{6}$/.test(rawCode)) {
		return res.status(400).json({ error: 'Invalid print code.' });
	}
	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) {
		return res.status(404).json({ error: 'Print job not found or expired.' });
	}
	const providedToken = getMutatingPreviewToken(req);
	if (!timingSafeTokenMatch(job.previewToken, providedToken)) {
		return res.status(403).json({
			error: 'Invalid or missing preview token.',
			errorCode: 'PREVIEW_TOKEN_INVALID',
		});
	}
	if (isJobBlockedFromMutation(rawCode, job)) {
		return res.status(409).json({
			error: 'Cannot replace file while payment is authorized or job is printing.',
			errorCode: 'JOB_PAID_OR_PRINTING',
		});
	}
	if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
		return res.status(400).json({ error: 'No replacement file uploaded.' });
	}

	let newFilePath = null;
	try {
		const { pdfBuffer, numPages, isImage, isEncryptedPdf } = await normalizeUploadedFileToPdf(req.file);

		// Re-check mutation guard after async processing
		const latestCodes = readCodes();
		const latestJob = latestCodes[rawCode];
		if (!latestJob) {
			return res.status(404).json({ error: 'Print job not found or expired.' });
		}
		if (isJobBlockedFromMutation(rawCode, latestJob)) {
			return res.status(409).json({
				error: 'Cannot replace file while payment is authorized or job is printing.',
				errorCode: 'JOB_PAID_OR_PRINTING',
			});
		}

		const oldFilename = latestJob.filename;
		const newFilename = `${Date.now()}-${rawCode}.pdf`;
		const originalName = sanitizeOriginalName(req.file.originalname, newFilename);
		newFilePath = path.join(uploadsDir, newFilename);
		fs.writeFileSync(newFilePath, pdfBuffer);

		latestJob.filename = newFilename;
		latestJob.originalName = originalName;
		latestJob.numPages = numPages;
		latestJob.isImage = isImage;
		latestJob.encrypted = isEncryptedPdf;
		latestJob.tier1Edits = null;
		latestCodes[rawCode] = latestJob;
		writeCodes(latestCodes);

		if (oldFilename && oldFilename !== newFilename) {
			const oldPath = path.join(uploadsDir, path.basename(oldFilename));
			try { if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath); } catch (_) {}
		}
		return res.json({
			printCode: rawCode,
			numPages,
			originalName,
			isImage,
			encrypted: isEncryptedPdf,
			previewToken: latestJob.previewToken,
		});
	} catch (err) {
		if (newFilePath) {
			try { if (fs.existsSync(newFilePath)) fs.unlinkSync(newFilePath); } catch (_) {}
		}
		if (err instanceof ConversionError) {
			return res.status(err.statusCode).json({ error: err.message, errorCode: err.errorCode });
		}
		console.error('Error replacing file:', err?.message || 'conversion failed');
		return res.status(500).json({ error: 'Failed to replace file.' });
	}
});

// DELETE /job/:code -> instant zero-PII session purge ("Delete My File Now")
app.delete('/job/:code', (req, res) => {
	const rawCode = String(req.params.code || '').trim();
	if (!/^\d{6}$/.test(rawCode)) {
		return res.status(400).json({ error: 'Invalid print code.' });
	}
	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) {
		return res.status(404).json({ error: 'Print job not found or expired.' });
	}
	const providedToken = getMutatingPreviewToken(req);
	if (!timingSafeTokenMatch(job.previewToken, providedToken)) {
		return res.status(403).json({
			error: 'Invalid or missing preview token.',
			errorCode: 'PREVIEW_TOKEN_INVALID',
		});
	}
	if (isJobBlockedFromMutation(rawCode, job)) {
		return res.status(409).json({
			error: 'Cannot delete while payment is authorized or job is printing.',
			errorCode: 'JOB_PAID_OR_PRINTING',
		});
	}

	const filePath = path.join(uploadsDir, path.basename(job.filename || ''));
	try { if (job.filename && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (_) {}
	if (job.voucherCode && job.voucherReservationRef) {
		store.releaseVoucherReservation(job.voucherCode, job.voucherReservationRef);
	}
	delete codes[rawCode];
	writeCodes(codes);
	recordDeletionAudit('user_deleted', { source: 'user_purge' });
	return res.json({ purged: true });
});

// GET /preview/:code/:page -> token-scoped, rate-limited, no-store PNG preview of one page
app.get('/preview/:code/:page', async (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (previewLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many preview requests. Please wait a moment and try again.' });
	}
	previewLimiter.record(clientIp);

	const rawCode = String(req.params.code || '').trim();
	const pageNum = parseInt(req.params.page, 10);
	const providedToken = String(req.query.token || req.headers['x-inkdrop-preview-token'] || '').trim();

	if (!/^\d{6}$/.test(rawCode)) {
		return res.status(400).json({ error: 'Invalid print code.' });
	}
	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) {
		return res.status(404).json({ error: 'Print job not found or expired.' });
	}
	if (!timingSafeTokenMatch(job.previewToken, providedToken)) {
		return res.status(403).json({ error: 'Invalid or missing preview token.' });
	}
	if (job.encrypted) {
		return res.status(422).json({ error: 'Unlock PDF before previewing.', errorCode: 'PDF_ENCRYPTED' });
	}
	if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > job.numPages) {
		return res.status(400).json({ error: `Page must be between 1 and ${job.numPages}.` });
	}

	const filePath = path.join(uploadsDir, path.basename(job.filename || ''));
	if (!fs.existsSync(filePath)) {
		return res.status(404).json({ error: 'Print file is no longer available.' });
	}

	try {
		const pngBuf = await renderPdfPagePreview({
			filePath,
			pageNumber: pageNum,
			totalPages: job.numPages,
			rotationDeg: normalizeRotation(req.query.rot),
			fitMode: normalizeFitMode(req.query.scaleMode || req.query.fit),
			orientation: normalizeOrientation(req.query.orientation || req.query.orient),
			paperSize: req.query.paper === 'legal' ? 'legal' : 'letter',
		});
		res.set({
			'Content-Type': 'image/png',
			'Cache-Control': 'no-store, private, max-age=0',
			'Pragma': 'no-cache',
			'X-Content-Type-Options': 'nosniff',
		});
		return res.send(pngBuf);
	} catch (err) {
		console.error('Preview render error:', err.message);
		return res.status(500).json({ error: 'Could not render page preview.' });
	}
});

// POST /get-job-details -> kiosk fetches file metadata + paid retry status for code (never exposes internal filename)
app.post('/get-job-details', async (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (lookupLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many code lookups. Please wait a few minutes and try again.' });
	}

	const rawCode = String(req.body?.printCode || '').trim();
	if (!/^\d{6}$/.test(rawCode)) {
		lookupLimiter.record(clientIp);
		return res.status(400).json({ error: 'Please enter a valid 6-digit print code.' });
	}

	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) {
		lookupLimiter.record(clientIp);
		return res.status(404).json({ error: 'Invalid Print Code.' });
	}

	let alreadyPaid = Boolean(job.paid || job.paymentAuthorized);
	let paymentReference = job.paymentReference || formatPaymentReference(job.paymentIntentId);
	let paidAt = typeof job.paidAt === 'number' && job.paidAt > 0 ? job.paidAt : null;

	if (!MOCK_PAYMENTS && !alreadyPaid && job.paymentIntentId && !String(job.paymentIntentId).startsWith('pi_mock_')) {
		try {
			const pi = await stripe.paymentIntents.retrieve(job.paymentIntentId);
			if (pi.status === 'succeeded' || pi.status === 'requires_capture') {
				alreadyPaid = true;
				paidAt = paidAt || Date.now();
				paymentReference = formatPaymentReference(job.paymentIntentId);
				const latestCodes = readCodes();
				if (latestCodes[rawCode]) {
					if (pi.status === 'succeeded') latestCodes[rawCode].paid = true;
					else latestCodes[rawCode].paymentAuthorized = true;
					latestCodes[rawCode].paidAt = latestCodes[rawCode].paidAt || paidAt;
					latestCodes[rawCode].paymentReference = paymentReference;
					writeCodes(latestCodes);
				}
			}
		} catch (err) {
			console.warn('Could not verify PaymentIntent during job lookup:', err.message);
		}
	}

	const createdAt = typeof job.createdAt === 'number' && job.createdAt > 0 ? job.createdAt : Date.now();
	const hasProtectedRetention = alreadyPaid || (!MOCK_PAYMENTS && Boolean(job.paymentIntentId) && !String(job.paymentIntentId).startsWith('pi_mock_'));
	const anchorTs = hasProtectedRetention && paidAt ? paidAt : createdAt;
	const ttlMs = hasProtectedRetention ? PAID_JOB_RETENTION_MS : JOB_TTL_MS;
	const expiresAt = new Date(anchorTs + ttlMs).toISOString();

	res.json({
		originalName: job.originalName || 'document.pdf',
		numPages: job.numPages,
		isImage: Boolean(job.isImage),
		alreadyPaid,
		paymentReference: alreadyPaid ? paymentReference : null,
		preferredOptions: job.preferredOptions || null,
		tier1Edits: job.tier1Edits || null,
		encrypted: Boolean(job.encrypted),
		expiresAt,
	});
});

// POST /create-payment-intent -> create manual-capture PaymentIntent with validated options & tax breakdown
app.post('/create-payment-intent', async (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (paymentLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many payment attempts. Please wait a few minutes and try again.' });
	}
	paymentLimiter.record(clientIp);

	const rawCode = String(req.body?.printCode || '').trim();
	if (!/^\d{6}$/.test(rawCode)) {
		return res.status(400).json({ error: 'Invalid 6-digit printCode.' });
	}

	const rawCopies = req.body?.copies ?? 1;
	const copies = Number(rawCopies);
	if (!Number.isInteger(copies) || copies < 1 || copies > MAX_COPIES) {
		return res.status(400).json({ error: `Copies must be a whole number between 1 and ${MAX_COPIES}.` });
	}

	const paperSize = String(req.body?.paperSize || 'letter').toLowerCase();
	if (!ALLOWED_PAPER_SIZES.has(paperSize)) {
		return res.status(400).json({ error: 'Paper size must be either "letter" or "legal".' });
	}

	const isColor = req.body?.isColor === true;
	const requestedDuplex = req.body?.isDuplex === true;

	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) return res.status(404).json({ error: 'Invalid Print Code.' });

	if (job.paid === true || job.paymentAuthorized === true) {
		return res.status(409).json({
			error: 'Payment already succeeded or is authorized for this print code. Click Retry Print instead of paying again.',
			alreadyPaid: true,
			paymentStatus: job.paid ? 'succeeded' : 'requires_capture',
			paymentReference: job.paymentReference || formatPaymentReference(job.paymentIntentId),
			supportContact: SUPPORT_CONTACT,
		});
	}

	let appliedVoucher = null;
	const rawVoucherCode = String(req.body?.voucherCode || '').trim().toUpperCase();
	if (rawVoucherCode) {
		const vouchers = getConfiguredVouchers();
		appliedVoucher = vouchers.get(rawVoucherCode) || null;
		if (!appliedVoucher) {
			return res.status(400).json({ error: 'Invalid promo code.' });
		}
		if (store.isVoucherRedeemed(rawVoucherCode)) {
			return res.status(409).json({ error: 'This single-use promo code has already been redeemed.' });
		}
	}

	if (job.encrypted) {
		return res.status(422).json({ error: 'Unlock this PDF before checkout.', errorCode: 'PDF_ENCRYPTED' });
	}
	const rawPageRange = req.body?.pageRange ?? 'all';
	const parsedRange = parsePageRange(rawPageRange, job.numPages);
	if (!parsedRange.valid) {
		return res.status(400).json({ error: parsedRange.error });
	}
	const parsedRotations = validatePageRotations(req.body?.pageRotations, job.numPages);
	if (!parsedRotations.valid) {
		return res.status(400).json({ error: parsedRotations.error });
	}
	const rotationDeg = normalizeRotation(req.body?.rotationDeg);
	const scaleMode = normalizeScaleMode(req.body?.scaleMode, req.body?.fitMode);
	const fitMode = normalizeFitMode(req.body?.fitMode);
	const orientation = normalizeOrientation(req.body?.orientation);
	const duplexEdge = normalizeDuplexEdge(req.body?.duplexEdge);
	const previewConfirmed = Boolean(req.body?.previewConfirmed);
	const tier1Edits = {
		pageRange: parsedRange.normalized,
		selectedPageCount: parsedRange.pageCount,
		rotationDeg,
		pageRotations: parsedRotations.normalized,
		scaleMode,
		fitMode,
		orientation,
		duplexEdge,
		previewConfirmed,
	};
	job.tier1Edits = tier1Edits;

	const breakdown = calculateAmountCents({
		numPages: parsedRange.pageCount,
		copies,
		isColor,
		paperSize,
		isDuplex: requestedDuplex && parsedRange.pageCount > 1,
		voucher: appliedVoucher,
	});
	const { rawSubtotalCents, remainderWaivedCents, freeVoucher, subtotalCents, taxCents, totalCents, discountCents, effectiveDuplex } = breakdown;

	// 100% or remainder-waived single-use voucher -> bypass Stripe completely and authorize free print
	if (appliedVoucher && totalCents === 0) {
		const voucherPiId = `pi_voucher_${Date.now()}_${rawCode}`;
		const voucherRef = formatPaymentReference(voucherPiId);
		if (!store.redeemVoucher(appliedVoucher.code, { discountCents, paymentReference: voucherRef })) {
			return res.status(409).json({ error: 'This single-use promo code has already been redeemed.' });
		}
		job.paymentIntentId = voucherPiId;
		job.paymentReference = voucherRef;
		job.voucherReservationRef = voucherRef;
		job.paid = true;
		job.paidAt = Date.now();
		job.voucherCode = appliedVoucher.code;
		job.printOptions = {
			copies: String(copies),
			isColor: String(isColor),
			paperSize,
			isDuplex: String(effectiveDuplex),
		};
		job.amountBreakdown = { rawSubtotalCents, discountCents, remainderWaivedCents, subtotalCents, taxCents, totalCents };
		writeCodes(codes);
		return res.json({
			paymentIntentId: job.paymentIntentId,
			clientSecret: null,
			freeVoucher: true,
			voucherCode: appliedVoucher.code,
			rawSubtotalCents,
			discountCents,
			remainderWaivedCents,
			subtotalCents,
			taxCents,
			totalCents,
			finalAmount: 0,
			taxLabel: TAX_LABEL,
			taxRateBps: TAX_RATE_BPS,
			taxInclusive: TAX_INCLUSIVE,
			mock: MOCK_PAYMENTS,
		});
	}

	if (MOCK_PAYMENTS) {
		job.paymentIntentId = `pi_mock_${Date.now()}_${rawCode}`;
		job.printOptions = {
			copies: String(copies),
			isColor: String(isColor),
			paperSize,
			isDuplex: String(effectiveDuplex),
		};
		job.amountBreakdown = { rawSubtotalCents, discountCents, remainderWaivedCents, subtotalCents, taxCents, totalCents };
		if (appliedVoucher) job.voucherCode = appliedVoucher.code;
		writeCodes(codes);
		return res.json({
			paymentIntentId: job.paymentIntentId,
			clientSecret: 'mock_client_secret',
			voucherCode: appliedVoucher ? appliedVoucher.code : null,
			rawSubtotalCents,
			discountCents,
			remainderWaivedCents,
			subtotalCents,
			taxCents,
			totalCents,
			finalAmount: totalCents,
			taxLabel: TAX_LABEL,
			taxRateBps: TAX_RATE_BPS,
			taxInclusive: TAX_INCLUSIVE,
			mock: true,
		});
	}

	if (!hasRealStripeSecretKey()) {
		return res.status(500).json({
			error: 'Stripe test keys are not configured in .env. Add real sk_test_/pk_test_ keys or set MOCK_PAYMENTS=true for local testing.',
		});
	}

	// Pre-flight cabinet printer check in real printer modes (ipp / pjl) before authorizing customer card
	if (getPrinterConfig().mode !== 'simulate') {
		try {
			const printerStatus = await checkPrinterReady();
			if (!printerStatus.ready) {
				return res.status(503).json({
					error: 'Cabinet printer is currently unavailable or needs attention. You have not been charged.',
					printerStatus,
				});
			}
		} catch (statusErr) {
			return res.status(503).json({
				error: 'Could not reach the cabinet printer. You have not been charged.',
			});
		}
	}

	// Check existing PaymentIntent before creating a new one to prevent double charges
	let piAttempt = Number.isInteger(job.piAttempt) ? job.piAttempt : 0;
	if (job.paymentIntentId && !String(job.paymentIntentId).startsWith('pi_mock_')) {
		try {
			const existingPi = await stripe.paymentIntents.retrieve(job.paymentIntentId);
			if (existingPi.status === 'succeeded' || existingPi.status === 'requires_capture' || existingPi.status === 'processing') {
				const existingRef = formatPaymentReference(job.paymentIntentId);
				if (existingPi.status === 'succeeded' || existingPi.status === 'requires_capture') {
					const latestCodes = readCodes();
					if (latestCodes[rawCode]) {
						if (existingPi.status === 'succeeded') latestCodes[rawCode].paid = true;
						else latestCodes[rawCode].paymentAuthorized = true;
						latestCodes[rawCode].paidAt = latestCodes[rawCode].paidAt || Date.now();
						latestCodes[rawCode].paymentReference = existingRef;
						writeCodes(latestCodes);
					}
				}
				return res.status(409).json({
					error: 'Payment already succeeded or is processing for this print code. Click Retry Print instead of paying again.',
					alreadyPaid: existingPi.status === 'succeeded' || existingPi.status === 'requires_capture',
					paymentStatus: existingPi.status,
					paymentReference: existingRef,
					supportContact: SUPPORT_CONTACT,
				});
			}
			if (existingPi.status !== 'canceled') {
				await stripe.paymentIntents.cancel(job.paymentIntentId);
				if (job.voucherCode && job.voucherReservationRef) {
					store.releaseVoucherReservation(job.voucherCode, job.voucherReservationRef);
					job.voucherReservationRef = null;
				}
				piAttempt += 1;
			}
		} catch (cancelErr) {
			console.warn('Could not verify/cancel previous PaymentIntent:', cancelErr.message);
		}
	}

	let voucherReservationRef = null;
	if (appliedVoucher) {
		voucherReservationRef = `rsv_${Date.now()}_${rawCode}`;
		if (!store.redeemVoucher(appliedVoucher.code, { discountCents, paymentReference: voucherReservationRef })) {
			return res.status(409).json({ error: 'This single-use promo code has already been redeemed.' });
		}
	}

	try {
		const idempotencyKey = buildStripeIdempotencyKey({ code: rawCode, copies, isColor, paperSize, isDuplex: effectiveDuplex, duplexEdge, totalCents, piAttempt, tier1Edits });
		const paymentIntent = await stripe.paymentIntents.create({
			amount: totalCents,
			currency: CURRENCY,
			capture_method: 'manual',
			automatic_payment_methods: { enabled: true },
			metadata: {
				printCode: rawCode,
				copies: String(copies),
				isColor: String(isColor),
				paperSize,
				isDuplex: String(effectiveDuplex),
				duplexEdge,
				scaleMode,
				orientation,
				subtotalCents: String(subtotalCents),
				taxCents: String(taxCents),
				totalCents: String(totalCents),
				taxLabel: TAX_LABEL,
				taxRateBps: String(TAX_RATE_BPS),
				voucherCode: appliedVoucher ? appliedVoucher.code : '',
				discountCents: String(discountCents),
			},
		}, { idempotencyKey });

		// Re-read after await so concurrent uploads/updates are never overwritten
		const latestCodes = readCodes();
		if (!latestCodes[rawCode]) {
			if (appliedVoucher && voucherReservationRef) {
				store.releaseVoucherReservation(appliedVoucher.code, voucherReservationRef);
			}
			try { await stripe.paymentIntents.cancel(paymentIntent.id); } catch (_) {}
			return res.status(404).json({ error: 'Print job expired or was removed.' });
		}
		latestCodes[rawCode].paymentIntentId = paymentIntent.id;
		latestCodes[rawCode].piAttempt = piAttempt;
		latestCodes[rawCode].amountBreakdown = { rawSubtotalCents, discountCents, remainderWaivedCents, subtotalCents, taxCents, totalCents };
		latestCodes[rawCode].tier1Edits = tier1Edits;
		if (appliedVoucher) {
			latestCodes[rawCode].voucherCode = appliedVoucher.code;
			latestCodes[rawCode].voucherReservationRef = voucherReservationRef;
		}
		writeCodes(latestCodes);

		res.json({
			paymentIntentId: paymentIntent.id,
			clientSecret: paymentIntent.client_secret,
			voucherCode: appliedVoucher ? appliedVoucher.code : null,
			rawSubtotalCents,
			discountCents,
			remainderWaivedCents,
			subtotalCents,
			taxCents,
			totalCents,
			finalAmount: totalCents,
			taxLabel: TAX_LABEL,
			taxRateBps: TAX_RATE_BPS,
			taxInclusive: TAX_INCLUSIVE,
			mock: false,
		});
	} catch (err) {
		if (appliedVoucher && voucherReservationRef) {
			store.releaseVoucherReservation(appliedVoucher.code, voucherReservationRef);
		}
		console.error('Error creating PaymentIntent:', err);
		const detail = err?.type === 'StripeAuthenticationError'
			? 'Invalid Stripe API key in .env. Check STRIPE_SECRET_KEY or set MOCK_PAYMENTS=true for local testing.'
			: 'Could not create payment intent.';
		res.status(500).json({ error: detail });
	}
});

// POST /print -> verify payment authorization/success, verify metadata.printCode, print, then capture (or cancel on failure)
app.post('/print', async (req, res) => {
	const rawCode = String(req.body?.printCode || '').trim();
	if (!/^\d{6}$/.test(rawCode)) return res.status(400).json({ error: 'Invalid 6-digit printCode.' });

	const codes = readCodes();
	const job = codes[rawCode];
	if (!job || !job.paymentIntentId) return res.status(400).json({ error: 'Payment has not been initiated for this job.' });

	const filePath = path.join(uploadsDir, path.basename(job.filename));
	if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found.' });

	let verifiedPaymentRef = job.paymentReference || formatPaymentReference(job.paymentIntentId);
	const isVoucherPi = String(job.paymentIntentId).startsWith('pi_voucher_') && job.paid === true;
	const isMockPi = isVoucherPi || (MOCK_PAYMENTS && String(job.paymentIntentId).startsWith('pi_mock_'));

	if (!store.acquirePrintLock(rawCode)) {
		return res.status(409).json({
			error: 'This print job is already printing. Please wait.',
			paymentReference: verifiedPaymentRef,
			supportContact: SUPPORT_CONTACT,
		});
	}

	let paymentIntent = null;
	let needsCapture = false;
	let printDispatched = false;
	try {
		let metadata = {};
		if (isMockPi) {
			metadata = job.printOptions || {};
		} else {
			paymentIntent = await stripe.paymentIntents.retrieve(job.paymentIntentId);
			if (paymentIntent.status !== 'succeeded' && paymentIntent.status !== 'requires_capture') {
				return res.status(400).json({ error: 'Payment not successful.' });
			}
			if (String(paymentIntent.metadata?.printCode || '').trim() !== rawCode) {
				return res.status(403).json({ error: 'PaymentIntent does not match this print code.' });
			}
			needsCapture = paymentIntent.status === 'requires_capture';
			metadata = paymentIntent.metadata || {};
		}

		verifiedPaymentRef = formatPaymentReference(job.paymentIntentId);

		// Persist paid/authorized status before sending to printer so a transient failure protects the job from TTL cleanup
		const prePrintCodes = readCodes();
		if (prePrintCodes[rawCode]) {
			if (needsCapture) prePrintCodes[rawCode].paymentAuthorized = true;
			else prePrintCodes[rawCode].paid = true;
			prePrintCodes[rawCode].paidAt = prePrintCodes[rawCode].paidAt || Date.now();
			prePrintCodes[rawCode].paymentReference = verifiedPaymentRef;
			writeCodes(prePrintCodes);
		}

		const { copies = '1', isColor = 'false', paperSize = 'letter', isDuplex = 'false' } = metadata;

		const duplexActive = isDuplex === 'true' && job.numPages > 1;
		const duplexEdge = normalizeDuplexEdge(job.tier1Edits?.duplexEdge || metadata.duplexEdge);
		const scaleMode = normalizeScaleMode(job.tier1Edits?.scaleMode || metadata.scaleMode, job.tier1Edits?.fitMode);
		const orientation = normalizeOrientation(job.tier1Edits?.orientation || metadata.orientation);
		const printOptions = {
			copies: parseInt(copies, 10) || 1,
			paperSize: paperSize === 'legal' ? 'Legal' : 'Letter',
			duplex: duplexActive ? (duplexEdge === 'short_edge' ? 'DuplexTumble' : 'DuplexNoTumble') : 'None',
			...(duplexActive ? { duplexEdge } : {}),
			scaleMode,
			orientation,
			color: isColor === 'true' ? 'color' : 'monochrome',
		};

		// Pre-flight IPP Validate-Job (0x0004) in IPP mode before submitting document bytes
		if (getPrinterConfig().mode === 'ipp') {
			const validation = await validatePrintJob({
				jobName: job.originalName || job.filename,
				printOptions,
			});
			if (!validation.valid) {
				throw new Error(validation.reason || 'Printer rejected requested print options.');
			}
		}

		// Send PDF + printOptions via IPP (primary), PJL/9100 (fallback), or simulate
		let pdfBuffer = fs.readFileSync(filePath);
		if (job.isImage && printOptions.paperSize === 'Legal') {
			pdfBuffer = await refitPdfForPaper(pdfBuffer, 'legal');
		}
		let printedPageCount = Number(job.numPages) || 1;
		if (job.tier1Edits) {
			const edited = await applyTier1EditsToPdf(pdfBuffer, {
				pageRange: job.tier1Edits.pageRange,
				rotationDeg: job.tier1Edits.rotationDeg,
			});
			pdfBuffer = await applyPerPageRotationsToPdf(edited.buffer, job.tier1Edits.pageRotations, edited.selectedPages);
			printedPageCount = edited.pageCount;
			if (printedPageCount <= 1 && printOptions.duplex !== 'None') {
				printOptions.duplex = 'None';
			}
		}
		const printResult = await sendPrintJob(pdfBuffer, {
			jobName: job.originalName || job.filename,
			printOptions,
		});
		if (printResult && printResult.substituted) {
			const subErr = new Error('Printer substituted requested print attributes; voiding hold for safety.');
			subErr.code = 'IPP_SUBSTITUTED_ATTRS';
			throw subErr;
		}
		printDispatched = true;

		// Capture authorized manual-capture PaymentIntent only after print submission succeeds
		if (needsCapture) {
			await stripe.paymentIntents.capture(job.paymentIntentId);
		}

		const amountBreakdown = job.amountBreakdown || null;
		if (job.voucherCode && !isVoucherPi && !job.voucherReservationRef) {
			store.redeemVoucher(job.voucherCode, {
				discountCents: amountBreakdown ? amountBreakdown.discountCents || 0 : 0,
				paymentReference: verifiedPaymentRef,
			});
		}
		unlinkJobFile(job, 'printed');
		const receiptPayload = {
			ref: verifiedPaymentRef,
			numPages: printedPageCount,
			copies: printOptions.copies,
			isColor: printOptions.color === 'color',
			paperSize: printOptions.paperSize.toLowerCase(),
			isDuplex: printOptions.duplex !== 'None',
			rawSubtotalCents: amountBreakdown ? (amountBreakdown.rawSubtotalCents ?? amountBreakdown.subtotalCents) : 0,
			discountCents: amountBreakdown ? (amountBreakdown.discountCents || 0) : 0,
			remainderWaivedCents: amountBreakdown ? (amountBreakdown.remainderWaivedCents || 0) : 0,
			voucherCode: job.voucherCode || null,
			subtotalCents: amountBreakdown ? amountBreakdown.subtotalCents : 0,
			taxCents: amountBreakdown ? amountBreakdown.taxCents : 0,
			totalCents: amountBreakdown ? amountBreakdown.totalCents : 0,
			taxLabel: TAX_LABEL,
			taxRateBps: TAX_RATE_BPS,
			taxInclusive: TAX_INCLUSIVE,
			currency: CURRENCY,
			businessTaxId: BUSINESS_TAX_ID,
			supportContact: SUPPORT_CONTACT,
			protocol: printResult.protocol,
		};
		recordReceipt(receiptPayload);
		recordPilotMetric({
			outcome: 'completed',
			mock: Boolean(MOCK_PAYMENTS || String(job.paymentIntentId).startsWith('pi_mock_')),
			isVoucher: Boolean(isVoucherPi || job.voucherCode),
			numPages: receiptPayload.numPages,
			copies: receiptPayload.copies,
			isColor: receiptPayload.isColor,
			paperSize: receiptPayload.paperSize,
			isDuplex: receiptPayload.isDuplex,
			subtotalCents: receiptPayload.subtotalCents,
			taxCents: receiptPayload.taxCents,
			totalCents: receiptPayload.totalCents,
			taxLabel: TAX_LABEL,
			protocol: printResult.protocol,
		});
		// Re-read after await so concurrent uploads/updates are never overwritten
		const latestCodes = readCodes();
		delete latestCodes[rawCode];
		writeCodes(latestCodes);

		res.json({
			success: true,
			message: printResult.message,
			protocol: printResult.protocol,
			printOptions,
			paymentReference: verifiedPaymentRef,
			receiptUrl: verifiedPaymentRef ? `/receipt/${verifiedPaymentRef}` : null,
			subtotalCents: amountBreakdown ? amountBreakdown.subtotalCents : null,
			taxCents: amountBreakdown ? amountBreakdown.taxCents : null,
			totalCents: amountBreakdown ? amountBreakdown.totalCents : null,
			taxLabel: TAX_LABEL,
			businessTaxId: BUSINESS_TAX_ID,
			supportContact: SUPPORT_CONTACT,
		});
	} catch (err) {
		// Release authorization if printing failed before dispatch/capture so customer is never charged
		let paymentVoided = false;
		if (!printDispatched && needsCapture && job.paymentIntentId) {
			try {
				await stripe.paymentIntents.cancel(job.paymentIntentId);
				if (job.voucherCode && job.voucherReservationRef) {
					store.releaseVoucherReservation(job.voucherCode, job.voucherReservationRef);
				}
				paymentVoided = true;
				const failCodes = readCodes();
				if (failCodes[rawCode]) {
					failCodes[rawCode].paymentAuthorized = false;
					failCodes[rawCode].voucherReservationRef = null;
					failCodes[rawCode].piAttempt = (Number.isInteger(failCodes[rawCode].piAttempt) ? failCodes[rawCode].piAttempt : 0) + 1;
					writeCodes(failCodes);
				}
			} catch (cancelErr) {
				console.error('Failed to cancel uncaptured PaymentIntent after print failure:', cancelErr.message);
				if (job.voucherCode && job.voucherReservationRef) {
					console.warn('Voucher reservation remains held (fail-closed) after PaymentIntent cancel failure:', {
						voucherCode: job.voucherCode,
					});
				}
			}
		}
		recordPilotMetric({
			outcome: 'failed',
			numPages: job.numPages,
			protocol: getPrinterConfig().mode,
		});
		console.error('Printing error:', err);
		res.status(500).json({
			error: paymentVoided
				? 'Failed to send to printer. Your payment hold has been released — please try again when the printer is ready.'
				: 'Failed to send to printer.',
			paymentVoided,
			paymentReference: verifiedPaymentRef,
			supportContact: SUPPORT_CONTACT,
		});
	} finally {
		store.releasePrintLock(rawCode);
	}
});

function getLocalIP() {
	const interfaces = os.networkInterfaces();
	for (const name of Object.keys(interfaces)) {
		for (const iface of interfaces[name]) {
			if (iface.family === 'IPv4' && !iface.internal) {
				return iface.address;
			}
		}
	}
	return 'localhost';
}

async function sweepStuckPreAuths({ nowMs = Date.now(), stripeClient = stripe, staleMs = PREAUTH_STALE_MS } = {}) {
	const codes = readCodes();
	let voided = 0;
	let changed = false;
	for (const [code, job] of Object.entries(codes)) {
		if (store.isPrintLocked(code)) continue;
		if (!job || !job.paymentIntentId) continue;
		if (String(job.paymentIntentId).startsWith('pi_mock_')) continue;
		if (job.printed === true || job.paid === true) continue;
		const anchorTs = typeof job.paidAt === 'number' && job.paidAt > 0
			? job.paidAt
			: (typeof job.createdAt === 'number' ? job.createdAt : 0);
		if (anchorTs <= 0 || nowMs - anchorTs < staleMs) continue;
		try {
			const pi = await stripeClient.paymentIntents.retrieve(job.paymentIntentId);
			if (pi && pi.status === 'requires_capture') {
				await stripeClient.paymentIntents.cancel(job.paymentIntentId);
				if (job.voucherCode && job.voucherReservationRef) {
					store.releaseVoucherReservation(job.voucherCode, job.voucherReservationRef);
					job.voucherReservationRef = null;
				}
				job.paymentAuthorized = false;
				job.preauthVoidedAt = nowMs;
				job.lastPaymentEvent = 'preauth_auto_voided';
				recordDeletionAudit('preauth_auto_voided', {
					ageMinutes: Math.max(0, Math.round((nowMs - anchorTs) / 60000)),
				});
				recordPilotMetric({ outcome: 'preauth_voided' });
				voided += 1;
				changed = true;
			}
		} catch (err) {
			console.warn('Stuck pre-auth sweep warning:', err.message);
		}
	}
	if (changed) {
		writeCodes(codes);
	}
	return { voided };
}

cleanupExpiredJobs();
const cleanupTimer = setInterval(() => {
	cleanupExpiredJobs();
	if (!MOCK_PAYMENTS && hasRealStripeSecretKey()) {
		sweepStuckPreAuths().catch((e) => console.warn('Pre-auth sweep failed:', e.message));
	}
}, 15 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

if (HEARTBEAT_WEBHOOK_URL && process.env.NODE_ENV !== 'test') {
	const runHeartbeat = async () => {
		const snapshot = await collectTelemetry({
			checkPrinterReadyFn: () => checkPrinterReady(),
			uploadsDir,
			lowTonerPct: HEARTBEAT_LOW_TONER_PCT,
			lowDiskPct: HEARTBEAT_LOW_DISK_PCT,
		});
		await heartbeatDispatcher.dispatch(snapshot);
	};
	const hbTimer = setInterval(() => {
		runHeartbeat().catch((e) => console.warn('Heartbeat tick failed:', e.message));
	}, HEARTBEAT_INTERVAL_SEC * 1000);
	if (typeof hbTimer.unref === 'function') hbTimer.unref();
}

if (require.main === module) {
	app.listen(PORT, '0.0.0.0', () => {
		const localIP = getLocalIP();
		console.log(`Server running at http://localhost:${PORT}`);
		console.log(`Accessible on network at http://${localIP}:${PORT}`);
	});
}

module.exports = {
	validatePageRotations,
	buildStripeIdempotencyKey,
	app,
	store,
	parsePromoVouchers,
	calculateAmountCents,
	sanitizeOriginalName,
	hasPdfMagicBytes,
	hasHeifMagicBytes,
	cleanupExpiredJobs,
	sweepStuckPreAuths,
	voidPreAuthByRef,
	recordReceipt,
	findReceiptByRef,
	convertImageToPdf,
	fitImageToPaper,
	refitPdfForPaper,
	formatPaymentReference,
};

// Phase 2 roadmap: sandboxed LibreOffice conversion for .docx/.pptx/.odt/.rtf gated behind True-to-Paper Preview confirmation.
// Explicitly skipped for now: .pages, .html, and raw .xlsx.

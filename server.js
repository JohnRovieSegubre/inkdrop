// Load environment (try project .env first)
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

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
const { getPrinterConfig, checkPrinterReady, sendPrintJob } = require('./printer');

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

if (MOCK_PAYMENTS) {
	console.warn('Notice: MOCK_PAYMENTS=true — kiosk payments will run in local demo mode (no Stripe calls).');
} else if (!hasRealStripeSecretKey()) {
	console.warn('Warning: STRIPE_SECRET_KEY is missing or still a placeholder in .env — payment endpoints will fail until configured (or set MOCK_PAYMENTS=true for local testing).');
}
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || 'missing_key');

// --- app & config setup ---
const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10) || 3000;
const MAX_UPLOAD_MB = Math.max(1, parseInt(process.env.MAX_UPLOAD_MB || '25', 10) || 25);
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const JOB_TTL_MINUTES = Math.max(5, parseInt(process.env.JOB_TTL_MINUTES || '120', 10) || 120);
const JOB_TTL_MS = JOB_TTL_MINUTES * 60 * 1000;
const PAID_JOB_RETENTION_HOURS = Math.max(1, parsePositiveInt(process.env.PAID_JOB_RETENTION_HOURS, 24) || 24);
const PAID_JOB_RETENTION_MS = Math.max(JOB_TTL_MS, PAID_JOB_RETENTION_HOURS * 60 * 60 * 1000);
const MIN_CHARGE_CENTS = Math.max(50, parsePositiveInt(process.env.MIN_CHARGE_CENTS, 50));
const CURRENCY = String(process.env.CURRENCY || 'cad').trim().toLowerCase() || 'cad';
const SUPPORT_CONTACT = String(process.env.SUPPORT_CONTACT || '').trim() || null;
const MAX_COPIES = 99;
const ALLOWED_PAPER_SIZES = new Set(['letter', 'legal']);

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

// pricing from env (with safe NaN/invalid guards)
const pricing = {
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

// simple in-memory rate limiter for /get-job-details (20 requests / 5 min per IP)
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_HITS = parseInt(process.env.LOOKUP_RATE_LIMIT || '20', 10) || 20;
const lookupHits = new Map();
const printingCodes = new Set();

function pruneLookupHits() {
	const now = Date.now();
	for (const [ip, hits] of lookupHits.entries()) {
		const recent = hits.filter((ts) => now - ts < RATE_WINDOW_MS);
		if (recent.length === 0) {
			lookupHits.delete(ip);
		} else {
			lookupHits.set(ip, recent);
		}
	}
}

function isRateLimited(ip) {
	const now = Date.now();
	const recent = (lookupHits.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
	if (recent.length === 0) lookupHits.delete(ip);
	else lookupHits.set(ip, recent);
	return recent.length >= RATE_MAX_HITS;
}

function recordLookupFailure(ip) {
	const now = Date.now();
	const recent = (lookupHits.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
	recent.push(now);
	lookupHits.set(ip, recent);
}

// helper: sanitize uploaded display filename
function sanitizeOriginalName(rawName, fallback) {
	const base = path.basename(String(rawName || '')).replace(/[\r\n\t\x00-\x1f]/g, '').trim();
	return (base || fallback).slice(0, 120);
}

// helper: short human-readable receipt reference from a PaymentIntent ID
function formatPaymentReference(piId) {
	const cleaned = String(piId || '').replace(/[^a-zA-Z0-9]/g, '');
	if (!cleaned) return null;
	return cleaned.slice(-6).toUpperCase();
}

// helper: read/write mapping atomically (temp file + rename)
function readCodes() {
	try {
		if (fs.existsSync(PRINT_CODES_FILE)) {
			return JSON.parse(fs.readFileSync(PRINT_CODES_FILE, 'utf8') || '{}');
		}
	} catch (e) {
		console.error('Failed to read print codes file:', e);
	}
	return {};
}

function writeCodes(codes) {
	const suffix = crypto.randomBytes(4).toString('hex');
	const tmpFile = `${PRINT_CODES_FILE}.${process.pid}.${Date.now()}.${suffix}.tmp`;
	fs.writeFileSync(tmpFile, JSON.stringify(codes, null, 2), 'utf8');
	fs.renameSync(tmpFile, PRINT_CODES_FILE);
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

function unlinkJobFile(job) {
	if (!job || !job.filename) return;
	const fp = path.join(uploadsDir, path.basename(job.filename));
	try {
		if (fs.existsSync(fp)) fs.unlinkSync(fp);
	} catch (e) {
		console.warn('Could not delete expired file:', e.message);
	}
}

function cleanupExpiredJobs() {
	pruneLookupHits();
	const codes = readCodes();
	const now = Date.now();
	let changed = false;

	for (const [code, job] of Object.entries(codes)) {
		if (printingCodes.has(code)) continue;
		const createdAt = typeof job.createdAt === 'number' ? job.createdAt : 0;
		const isPaidUnprinted = job.paid === true && job.printed !== true;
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
				unlinkJobFile(job);
				delete codes[code];
				changed = true;
			}
			continue;
		}

		if (createdAt > 0 && now - createdAt > JOB_TTL_MS) {
			unlinkJobFile(job);
			delete codes[code];
			changed = true;
		}
	}

	if (changed) {
		writeCodes(codes);
	}
}

// Helper: check if file is an image
function isImageFile(mimetype) {
	return ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/bmp', 'image/webp'].includes(mimetype);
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

function calculateAmountCents({ numPages, copies, isColor, paperSize, isDuplex }) {
	const effectiveDuplex = Boolean(isDuplex) && numPages > 1;
	const pagePrice = isColor ? pricing.color : pricing.bw;
	let pricePerCopy = numPages * pagePrice;
	if (paperSize === 'legal') pricePerCopy *= pricing.legalMultiplier;
	if (effectiveDuplex) pricePerCopy *= pricing.duplexDiscount;
	const calculatedAmount = Math.round(pricePerCopy * copies);
	return {
		finalAmountInCents: Math.max(calculatedAmount, MIN_CHARGE_CENTS),
		effectiveDuplex,
	};
}

// --- routes ---
// GET /health -> lightweight uptime check
app.get('/health', (req, res) => {
	res.json({ ok: true, mockPayments: MOCK_PAYMENTS, printerMode: getPrinterConfig().mode, uptimeSec: Math.round(process.uptime()) });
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

// GET /config -> publishable key + pricing + retention/support metadata for upload & kiosk
app.get('/config', (req, res) => {
	res.json({
		publishableKey: hasRealStripePublishableKey() ? process.env.STRIPE_PUBLISHABLE_KEY.trim() : null,
		mockPayments: MOCK_PAYMENTS,
		maxUploadMb: MAX_UPLOAD_MB,
		jobTtlMinutes: JOB_TTL_MINUTES,
		supportContact: SUPPORT_CONTACT,
		pricing: {
			bw: pricing.bw,
			color: pricing.color,
			legalMultiplier: pricing.legalMultiplier,
			duplexDiscount: pricing.duplexDiscount,
			minChargeCents: MIN_CHARGE_CENTS,
			minChargeDollars: Number((MIN_CHARGE_CENTS / 100).toFixed(2)),
			currency: CURRENCY,
		},
	});
});

// POST /upload -> store file, count pages, return printCode & numPages (no payment)
app.post('/upload', (req, res, next) => {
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
		let pdfBuffer;
		let numPages;
		let isImage = false;
		const mimetype = String(req.file.mimetype || '').toLowerCase();
		const ext = path.extname(String(req.file.originalname || '')).toLowerCase();
		const looksLikePdf = mimetype === 'application/pdf' || (mimetype === 'application/octet-stream' && ext === '.pdf');
		const looksLikeImage = isImageFile(mimetype) || (mimetype === 'application/octet-stream' && ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'].includes(ext));

		if (looksLikePdf) {
			pdfBuffer = req.file.buffer;
			try {
				const pdfDoc = await PDFDocument.load(pdfBuffer);
				numPages = pdfDoc.getPageCount();
			} catch (pdfErr) {
				if (/encrypt/i.test(String(pdfErr?.message || ''))) {
					return res.status(400).json({
						error: 'This PDF is password-protected or encrypted. Please export an unlocked copy and re-upload.',
					});
				}
				throw pdfErr;
			}
			if (!Number.isInteger(numPages) || numPages < 1) {
				return res.status(400).json({ error: 'This PDF contains no printable pages.' });
			}
		} else if (looksLikeImage) {
			isImage = true;
			pdfBuffer = Buffer.from(await convertImageToPdf(req.file.buffer));
			numPages = 1;
		} else {
			return res.status(400).json({ error: 'Unsupported file type. Please upload a PDF or image (JPG, PNG, WebP, GIF, BMP).' });
		}

		const codes = readCodes();
		const printCode = generateUniquePrintCode(codes);
		const uniqueFilename = `${Date.now()}-${printCode}.pdf`;
		const originalName = sanitizeOriginalName(req.file.originalname, uniqueFilename);
		writtenFilePath = path.join(uploadsDir, uniqueFilename);
		fs.writeFileSync(writtenFilePath, pdfBuffer);

		codes[printCode] = {
			filename: uniqueFilename,
			originalName,
			numPages,
			isImage,
			createdAt: Date.now(),
		};
		writeCodes(codes);

		res.json({ printCode, numPages, originalName, isImage });
	} catch (err) {
		if (writtenFilePath) {
			try { if (fs.existsSync(writtenFilePath)) fs.unlinkSync(writtenFilePath); } catch (_) {}
		}
		console.error('Error processing upload:', err);
		res.status(500).json({ error: 'Failed to process file. Is it a valid PDF or image?' });
	}
});

// POST /get-job-details -> kiosk fetches file metadata + paid retry status for code
app.post('/get-job-details', async (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (isRateLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many code lookups. Please wait a few minutes and try again.' });
	}

	const rawCode = String(req.body?.printCode || '').trim();
	if (!/^\d{6}$/.test(rawCode)) {
		recordLookupFailure(clientIp);
		return res.status(400).json({ error: 'Please enter a valid 6-digit print code.' });
	}

	const codes = readCodes();
	const job = codes[rawCode];
	if (!job) {
		recordLookupFailure(clientIp);
		return res.status(404).json({ error: 'Invalid Print Code.' });
	}

	let alreadyPaid = Boolean(job.paid);
	let paymentReference = job.paymentReference || formatPaymentReference(job.paymentIntentId);
	let paidAt = typeof job.paidAt === 'number' && job.paidAt > 0 ? job.paidAt : null;

	if (!MOCK_PAYMENTS && !alreadyPaid && job.paymentIntentId && !String(job.paymentIntentId).startsWith('pi_mock_')) {
		try {
			const pi = await stripe.paymentIntents.retrieve(job.paymentIntentId);
			if (pi.status === 'succeeded') {
				alreadyPaid = true;
				paidAt = paidAt || Date.now();
				paymentReference = formatPaymentReference(job.paymentIntentId);
				const latestCodes = readCodes();
				if (latestCodes[rawCode]) {
					latestCodes[rawCode].paid = true;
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
		filename: job.filename,
		originalName: job.originalName || job.filename,
		numPages: job.numPages,
		isImage: Boolean(job.isImage),
		alreadyPaid,
		paymentReference: alreadyPaid ? paymentReference : null,
		expiresAt,
	});
});

// POST /create-payment-intent -> create PaymentIntent on kiosk with validated options
app.post('/create-payment-intent', async (req, res) => {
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

	if (job.paid === true) {
		return res.status(409).json({
			error: 'Payment already succeeded for this print code. Click Retry Print instead of paying again.',
			alreadyPaid: true,
			paymentStatus: 'succeeded',
			paymentReference: job.paymentReference || formatPaymentReference(job.paymentIntentId),
			supportContact: SUPPORT_CONTACT,
		});
	}

	const { finalAmountInCents, effectiveDuplex } = calculateAmountCents({
		numPages: job.numPages,
		copies,
		isColor,
		paperSize,
		isDuplex: requestedDuplex,
	});

	if (MOCK_PAYMENTS) {
		job.paymentIntentId = `pi_mock_${Date.now()}_${rawCode}`;
		job.printOptions = {
			copies: String(copies),
			isColor: String(isColor),
			paperSize,
			isDuplex: String(effectiveDuplex),
		};
		writeCodes(codes);
		return res.json({ clientSecret: 'mock_client_secret', finalAmount: finalAmountInCents, mock: true });
	}

	if (!hasRealStripeSecretKey()) {
		return res.status(500).json({
			error: 'Stripe test keys are not configured in .env. Add real sk_test_/pk_test_ keys or set MOCK_PAYMENTS=true for local testing.',
		});
	}

	// Pre-flight cabinet printer check in real printer modes (ipp / pjl) before charging customer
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
	if (job.paymentIntentId && !String(job.paymentIntentId).startsWith('pi_mock_')) {
		try {
			const existingPi = await stripe.paymentIntents.retrieve(job.paymentIntentId);
			if (existingPi.status === 'succeeded' || existingPi.status === 'processing') {
				const existingRef = formatPaymentReference(job.paymentIntentId);
				if (existingPi.status === 'succeeded') {
					const latestCodes = readCodes();
					if (latestCodes[rawCode]) {
						latestCodes[rawCode].paid = true;
						latestCodes[rawCode].paidAt = latestCodes[rawCode].paidAt || Date.now();
						latestCodes[rawCode].paymentReference = existingRef;
						writeCodes(latestCodes);
					}
				}
				return res.status(409).json({
					error: 'Payment already succeeded or is processing for this print code. Click Retry Print instead of paying again.',
					alreadyPaid: existingPi.status === 'succeeded',
					paymentStatus: existingPi.status,
					paymentReference: existingRef,
					supportContact: SUPPORT_CONTACT,
				});
			}
			if (existingPi.status !== 'canceled') {
				await stripe.paymentIntents.cancel(job.paymentIntentId);
			}
		} catch (cancelErr) {
			console.warn('Could not verify/cancel previous PaymentIntent:', cancelErr.message);
		}
	}

	try {
		const paymentIntent = await stripe.paymentIntents.create({
			amount: finalAmountInCents,
			currency: CURRENCY,
			automatic_payment_methods: { enabled: true },
			metadata: {
				printCode: rawCode,
				copies: String(copies),
				isColor: String(isColor),
				paperSize,
				isDuplex: String(effectiveDuplex),
			},
		});

		// Re-read after await so concurrent uploads/updates are never overwritten
		const latestCodes = readCodes();
		if (!latestCodes[rawCode]) {
			try { await stripe.paymentIntents.cancel(paymentIntent.id); } catch (_) {}
			return res.status(404).json({ error: 'Print job expired or was removed.' });
		}
		latestCodes[rawCode].paymentIntentId = paymentIntent.id;
		writeCodes(latestCodes);

		res.json({ clientSecret: paymentIntent.client_secret, finalAmount: finalAmountInCents, mock: false });
	} catch (err) {
		console.error('Error creating PaymentIntent:', err);
		const detail = err?.type === 'StripeAuthenticationError'
			? 'Invalid Stripe API key in .env. Check STRIPE_SECRET_KEY or set MOCK_PAYMENTS=true for local testing.'
			: 'Could not create payment intent.';
		res.status(500).json({ error: detail });
	}
});

// POST /print -> verify payment succeeded, print and cleanup
app.post('/print', async (req, res) => {
	const rawCode = String(req.body?.printCode || '').trim();
	if (!/^\d{6}$/.test(rawCode)) return res.status(400).json({ error: 'Invalid 6-digit printCode.' });

	const codes = readCodes();
	const job = codes[rawCode];
	if (!job || !job.paymentIntentId) return res.status(400).json({ error: 'Payment has not been initiated for this job.' });

	const filePath = path.join(uploadsDir, path.basename(job.filename));
	if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found.' });

	let verifiedPaymentRef = job.paymentReference || formatPaymentReference(job.paymentIntentId);

	if (printingCodes.has(rawCode)) {
		return res.status(409).json({
			error: 'This print job is already printing. Please wait.',
			paymentReference: verifiedPaymentRef,
			supportContact: SUPPORT_CONTACT,
		});
	}
	printingCodes.add(rawCode);

	try {
		let metadata = {};
		if (MOCK_PAYMENTS && String(job.paymentIntentId).startsWith('pi_mock_')) {
			metadata = job.printOptions || {};
		} else {
			const paymentIntent = await stripe.paymentIntents.retrieve(job.paymentIntentId);
			if (paymentIntent.status !== 'succeeded') {
				return res.status(400).json({ error: 'Payment not successful.' });
			}
			metadata = paymentIntent.metadata || {};
		}

		verifiedPaymentRef = formatPaymentReference(job.paymentIntentId);

		// Persist paid status before sending to printer so a print failure protects the paid job from TTL cleanup
		const prePrintCodes = readCodes();
		if (prePrintCodes[rawCode]) {
			prePrintCodes[rawCode].paid = true;
			prePrintCodes[rawCode].paidAt = prePrintCodes[rawCode].paidAt || Date.now();
			prePrintCodes[rawCode].paymentReference = verifiedPaymentRef;
			writeCodes(prePrintCodes);
		}

		const { copies = '1', isColor = 'false', paperSize = 'letter', isDuplex = 'false' } = metadata;

		const printOptions = {
			copies: parseInt(copies, 10) || 1,
			paperSize: paperSize === 'legal' ? 'Legal' : 'Letter',
			duplex: isDuplex === 'true' && job.numPages > 1 ? 'DuplexNoTumble' : 'None',
			color: isColor === 'true' ? 'color' : 'monochrome',
		};

		// Send PDF + printOptions via IPP (primary), PJL/9100 (fallback), or simulate
		let pdfBuffer = fs.readFileSync(filePath);
		if (job.isImage && printOptions.paperSize === 'Legal') {
			pdfBuffer = await refitPdfForPaper(pdfBuffer, 'legal');
		}
		const printResult = await sendPrintJob(pdfBuffer, {
			jobName: job.originalName || job.filename,
			printOptions,
		});

		try { fs.unlinkSync(filePath); } catch (e) { console.warn('Could not delete file:', e); }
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
			supportContact: SUPPORT_CONTACT,
		});
	} catch (err) {
		console.error('Printing error:', err);
		res.status(500).json({
			error: 'Failed to send to printer.',
			paymentReference: verifiedPaymentRef,
			supportContact: SUPPORT_CONTACT,
		});
	} finally {
		printingCodes.delete(rawCode);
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

cleanupExpiredJobs();
const cleanupTimer = setInterval(cleanupExpiredJobs, 15 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

if (require.main === module) {
	app.listen(PORT, '0.0.0.0', () => {
		const localIP = getLocalIP();
		console.log(`Server running at http://localhost:${PORT}`);
		console.log(`Accessible on network at http://${localIP}:${PORT}`);
	});
}

module.exports = {
	app,
	calculateAmountCents,
	sanitizeOriginalName,
	cleanupExpiredJobs,
	convertImageToPdf,
	fitImageToPaper,
	refitPdfForPaper,
	formatPaymentReference,
};

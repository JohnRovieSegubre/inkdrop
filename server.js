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
const { getPrinterConfig, checkPrinterReady, validatePrintJob, getJobAttributes, sendPrintJob } = require('./printer');
const { createStore } = require('./db');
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
const KIOSK_ID = String(process.env.KIOSK_ID || '').trim() || null;
const VENUE_NAME = String(process.env.VENUE_NAME || '').trim() || null;
const HEARTBEAT_TIMEOUT_MS = Math.max(1000, parsePositiveInt(process.env.HEARTBEAT_TIMEOUT_MS, 10000) || 10000);
const HEARTBEAT_LOW_DISK_PCT = Math.min(100, parsePositiveInt(process.env.HEARTBEAT_LOW_DISK_PCT, 10));
const IPP_JOB_POLL_INTERVAL_MS = Math.max(100, parsePositiveInt(process.env.IPP_JOB_POLL_INTERVAL_MS, 1500) || 1500);
const IPP_JOB_POLL_TIMEOUT_MS = Math.max(1000, parsePositiveInt(process.env.IPP_JOB_POLL_TIMEOUT_MS, 60000) || 60000);

function parsePromoVouchers(raw) {
	const map = new Map();
	const text = String(raw || '').trim();
	if (!text) return map;
	if (text.startsWith('{')) {
		try {
			const obj = JSON.parse(text);
			for (const [k, v] of Object.entries(obj)) {
				const code = String(k || '').trim().toUpperCase();
				if (!/^[A-Z0-9_-]{3,32}$/.test(code)) continue;
				if (v && typeof v === 'object') {
					if (v.type === 'percent' && Number(v.pct) > 0) map.set(code, { code, type: 'percent', value: Math.min(100, Number(v.pct)) });
					else if (v.type === 'fixed' && Number(v.cents) > 0) map.set(code, { code, type: 'fixed', value: Math.round(Number(v.cents)) });
				}
			}
			return map;
		} catch (_) { return map; }
	}
	for (const pair of text.split(',')) {
		const [rawCode, rawVal] = pair.split(':').map((s) => String(s || '').trim());
		const code = rawCode.toUpperCase();
		if (!/^[A-Z0-9_-]{3,32}$/.test(code) || !rawVal) continue;
		if (rawVal.endsWith('%')) {
			const pct = parseFloat(rawVal.slice(0, -1));
			if (Number.isFinite(pct) && pct > 0) map.set(code, { code, type: 'percent', value: Math.min(100, pct) });
		} else {
			const cents = parseInt(rawVal, 10);
			if (Number.isFinite(cents) && cents > 0) map.set(code, { code, type: 'fixed', value: cents });
		}
	}
	return map;
}

function getConfiguredVouchers() {
	return parsePromoVouchers(process.env.PROMO_VOUCHERS);
}
const MIN_CHARGE_CENTS = Math.max(50, parsePositiveInt(process.env.MIN_CHARGE_CENTS, 109));
const CURRENCY = String(process.env.CURRENCY || 'cad').trim().toLowerCase() || 'cad';
const SUPPORT_CONTACT = String(process.env.SUPPORT_CONTACT || '').trim() || null;
if (!MOCK_PAYMENTS && !SUPPORT_CONTACT) {
	console.warn('Warning: SUPPORT_CONTACT is not set in .env while MOCK_PAYMENTS=false — customer receipts and payment errors will omit a venue support contact.');
}
function parseNonNegativeInt(val, fallback = 0) {
	const n = parseInt(String(val ?? ''), 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const BUSINESS_TAX_ID = String(process.env.BUSINESS_TAX_ID || '').trim() || null;
const HAS_EXPLICIT_TAX_RATE = process.env.TAX_RATE_BPS !== undefined && String(process.env.TAX_RATE_BPS).trim() !== '';
const RAW_TAX_RATE_BPS = HAS_EXPLICIT_TAX_RATE ? parseNonNegativeInt(process.env.TAX_RATE_BPS, 0) : (BUSINESS_TAX_ID ? 500 : 0);
const TAX_RATE_BPS = BUSINESS_TAX_ID ? RAW_TAX_RATE_BPS : 0;
if (!MOCK_PAYMENTS && HAS_EXPLICIT_TAX_RATE && RAW_TAX_RATE_BPS > 0 && !BUSINESS_TAX_ID) {
	throw new Error('TAX_RATE_BPS > 0 requires BUSINESS_TAX_ID (CRA GST/HST BN) when MOCK_PAYMENTS=false.');
}
const TAX_LABEL = String(process.env.TAX_LABEL || 'GST').trim() || 'GST';
const TAX_INCLUSIVE = process.env.TAX_INCLUSIVE === 'true';
const MAX_COPIES = 99;
const ALLOWED_PAPER_SIZES = new Set(['letter', 'legal']);

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function timingSafeSecretMatch(provided, expected) {
	if (!provided || !expected) return false;
	const a = crypto.createHash('sha256').update(String(provided)).digest();
	const b = crypto.createHash('sha256').update(String(expected)).digest();
	return crypto.timingSafeEqual(a, b);
}

function requireAdminOrLocalhost(req, res, next) {
	const adminKey = String(process.env.ADMIN_API_KEY || '').trim();
	if (adminKey) {
		const authHeader = String(req.headers.authorization || '').trim();
		const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
		const headerKey = String(req.headers['x-admin-api-key'] || '').trim();
		const provided = bearer || headerKey;
		if (provided && timingSafeSecretMatch(provided, adminKey)) {
			return next();
		}
		return res.status(401).json({ error: 'Unauthorized.' });
	}
	const remoteAddr = String(req.socket?.remoteAddress || '');
	const hasForwarded = Boolean(req.headers['x-forwarded-for']);
	if (!hasForwarded && LOOPBACK_ADDRS.has(remoteAddr)) {
		return next();
	}
	return res.status(403).json({ error: 'Admin endpoint is restricted to localhost when ADMIN_API_KEY is not configured.' });
}

const PRINTER_STATUS_CACHE_TTL_MS = parseNonNegativeInt(process.env.PRINTER_STATUS_CACHE_TTL_MS, 5000);
let printerStatusCache = null;
let printerStatusInFlight = null;

function clearPrinterStatusCache() {
	printerStatusCache = null;
}

async function getCachedPrinterReady() {
	const now = Date.now();
	if (PRINTER_STATUS_CACHE_TTL_MS > 0 && printerStatusCache && printerStatusCache.expiresAt > now) {
		return printerStatusCache.value;
	}
	if (printerStatusInFlight) {
		return printerStatusInFlight;
	}
	printerStatusInFlight = Promise.resolve()
		.then(() => checkPrinterReady())
		.then((status) => {
			if (PRINTER_STATUS_CACHE_TTL_MS > 0) {
				printerStatusCache = { value: status, expiresAt: Date.now() + PRINTER_STATUS_CACHE_TTL_MS };
			}
			return status;
		})
		.finally(() => {
			printerStatusInFlight = null;
		});
	return printerStatusInFlight;
}

function checkRequestedCapabilities(capabilities, { isColor, isDuplex, paperSize } = {}) {
	if (!capabilities || typeof capabilities !== 'object') return { ok: true, missing: [], reason: null };
	const missing = [];
	if (isColor && capabilities.colorSupported === false) missing.push('color');
	if (isDuplex && capabilities.duplexSupported === false) missing.push('duplex');
	if (paperSize === 'legal' && capabilities.legalSupported === false) missing.push('legal');
	return missing.length === 0
		? { ok: true, missing: [], reason: null }
		: { ok: false, missing, reason: `Printer does not support requested option(s): ${missing.join(', ')}.` };
}

async function pollIppJobCompletion(jobId, {
	getJobAttributesFn = getJobAttributes,
	pollIntervalMs = IPP_JOB_POLL_INTERVAL_MS,
	timeoutMs = IPP_JOB_POLL_TIMEOUT_MS,
} = {}) {
	if (jobId === undefined || jobId === null || jobId === '') {
		const err = new Error('Printer did not return a job ID for completion verification.');
		err.code = 'IPP_JOB_NO_ID';
		throw err;
	}
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const attrs = await getJobAttributesFn(jobId);
		const state = Number(attrs?.jobState);
		if (state === 9) return { completed: true, jobState: 9, jobStateName: attrs.jobStateName || 'completed', attrs };
		if (state === 6 || state === 7 || state === 8) {
			const err = new Error(`Printer job ${jobId} ended with state ${attrs.jobStateName || state}.`);
			err.code = 'IPP_JOB_FAILED';
			err.jobState = state;
			err.jobStateReasons = attrs.jobStateReasons || [];
			throw err;
		}
		if (Date.now() >= deadline) {
			const err = new Error(`Timed out waiting for printer job ${jobId} to complete.`);
			err.code = 'IPP_JOB_TIMEOUT';
			throw err;
		}
		await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()))));
	}
}

// Baseline security headers
app.use((req, res, next) => {
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('X-Frame-Options', 'DENY');
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader(
		'Content-Security-Policy',
		[
			"default-src 'self'",
			"script-src 'self' 'unsafe-inline' https://js.stripe.com",
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' data: blob:",
			"connect-src 'self' https://api.stripe.com",
			"frame-src https://js.stripe.com https://hooks.stripe.com",
			"object-src 'none'",
			"base-uri 'self'",
			"frame-ancestors 'none'",
		].join('; ')
	);
	next();
});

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
	timeoutMs: HEARTBEAT_TIMEOUT_MS,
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

function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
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
const uploadStagingDir = path.join(uploadsDir, '.tmp');
if (!fs.existsSync(uploadStagingDir)) fs.mkdirSync(uploadStagingDir, { recursive: true });
const upload = multer({
	storage: multer.diskStorage({
		destination: (_req, _file, cb) => cb(null, uploadStagingDir),
		filename: (_req, _file, cb) => cb(null, `up-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`),
	}),
	limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

// simple in-memory sliding-window rate limiters (per IP / 5 min)
const RATE_WINDOW_MS = 5 * 60 * 1000;
function createRateLimiter(maxHits, windowMs = RATE_WINDOW_MS) {
	const hitsMap = new Map();
	return {
		prune() {
			const now = Date.now();
			for (const [ip, hits] of hitsMap.entries()) {
				const recent = hits.filter((ts) => now - ts < windowMs);
				if (recent.length === 0) hitsMap.delete(ip);
				else hitsMap.set(ip, recent);
			}
		},
		isLimited(ip) {
			const now = Date.now();
			const recent = (hitsMap.get(ip) || []).filter((ts) => now - ts < windowMs);
			if (recent.length === 0) hitsMap.delete(ip);
			else hitsMap.set(ip, recent);
			return recent.length >= maxHits;
		},
		record(ip) {
			const now = Date.now();
			const recent = (hitsMap.get(ip) || []).filter((ts) => now - ts < windowMs);
			recent.push(now);
			hitsMap.set(ip, recent);
		},
	};
}

const PREVIEW_RATE_WINDOW_MS = 15 * 60 * 1000;
const lookupLimiter = createRateLimiter(parseInt(process.env.LOOKUP_RATE_LIMIT || '20', 10) || 20);
const previewLimiter = createRateLimiter(parseInt(process.env.PREVIEW_RATE_LIMIT || '60', 10) || 60, PREVIEW_RATE_WINDOW_MS);
const voucherLimiter = createRateLimiter(parsePositiveInt(process.env.VOUCHER_RATE_LIMIT, 15));
const uploadLimiter = createRateLimiter(parseInt(process.env.UPLOAD_RATE_LIMIT || '30', 10) || 30);
const paymentLimiter = createRateLimiter(parseInt(process.env.PAYMENT_RATE_LIMIT || '20', 10) || 20);

// helper: sanitize uploaded display filename
function sanitizeOriginalName(rawName, fallback) {
	const base = path.basename(String(rawName || '')).replace(/[\r\n\t\x00-\x1f]/g, '').trim();
	return (base || fallback).slice(0, 120);
}

// helper: verify %PDF- magic bytes
function hasPdfMagicBytes(buffer) {
	return Buffer.isBuffer(buffer) && buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

// helper: verify ISO BMFF ftyp box for HEIC/HEIF/AVIF images
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'avif', 'avis']);
function hasHeifMagicBytes(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
	if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
	const majorBrand = buffer.subarray(8, 12).toString('ascii').toLowerCase();
	return HEIF_BRANDS.has(majorBrand);
}

function isHeifMimeOrExt(mimetype, ext) {
	return ['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(mimetype)
		|| ['.heic', '.heif'].includes(ext);
}

const OFFICE_DOC_EXTS = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.pages', '.odt', '.rtf']);

// helper: short human-readable receipt reference from a PaymentIntent ID
function formatPaymentReference(piId) {
	const cleaned = String(piId || '').replace(/[^a-zA-Z0-9]/g, '');
	if (!cleaned) return null;
	return cleaned.slice(-6).toUpperCase();
}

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
	voucherLimiter.prune();
	uploadLimiter.prune();
	paymentLimiter.prune();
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
}

// Helper: check if file is an image
function isImageFile(mimetype) {
	return ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/bmp', 'image/webp', 'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(mimetype);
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

function calculateAmountCents({ numPages, copies, isColor, paperSize, isDuplex, voucher = null }) {
	const effectiveDuplex = Boolean(isDuplex) && numPages > 1;
	const firstPagePrice = isColor ? pricing.firstPageColor : pricing.firstPageBw;
	const extraPagePrice = isColor ? pricing.color : pricing.bw;
	let pricePerCopy = firstPagePrice + Math.max(0, numPages - 1) * extraPagePrice;
	if (paperSize === 'legal') pricePerCopy *= pricing.legalMultiplier;
	if (effectiveDuplex) pricePerCopy *= pricing.duplexDiscount;
	const rawBaseCents = Math.max(Math.round(pricePerCopy * copies), MIN_CHARGE_CENTS);

	let discountCents = 0;
	if (voucher && voucher.type === 'percent') {
		discountCents = Math.min(rawBaseCents, Math.round((rawBaseCents * Number(voucher.value || 0)) / 100));
	} else if (voucher && voucher.type === 'fixed') {
		discountCents = Math.min(rawBaseCents, Math.round(Number(voucher.value || 0)));
	}
	const baseSubtotalCents = Math.max(0, rawBaseCents - discountCents);

	let subtotalCents = baseSubtotalCents;
	let taxCents = 0;
	let totalCents = baseSubtotalCents;

	if (baseSubtotalCents > 0 && TAX_RATE_BPS > 0) {
		if (TAX_INCLUSIVE) {
			totalCents = baseSubtotalCents;
			taxCents = Math.round((totalCents * TAX_RATE_BPS) / (10000 + TAX_RATE_BPS));
			subtotalCents = totalCents - taxCents;
		} else {
			subtotalCents = baseSubtotalCents;
			taxCents = Math.round((subtotalCents * TAX_RATE_BPS) / 10000);
			totalCents = subtotalCents + taxCents;
		}
	}

	return {
		rawSubtotalCents: rawBaseCents,
		discountCents,
		subtotalCents,
		taxCents,
		totalCents,
		finalAmountInCents: totalCents,
		effectiveDuplex,
		taxRateBps: TAX_RATE_BPS,
		taxLabel: TAX_LABEL,
		taxInclusive: TAX_INCLUSIVE,
		voucherCode: voucher ? voucher.code : null,
	};
}

// --- routes ---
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
	let mockJobsExcluded = 0;
	let completedJobs = 0;
	let failedJobs = 0;
	let preauthVoidedCount = 0;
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
		if (ev && ev.mock === true) {
			if (ev.outcome === 'completed') mockJobsExcluded += 1;
			continue;
		}
		const evTs = ev && ev.ts ? Date.parse(ev.ts) : NaN;
		const inRolling4Q = Number.isFinite(evTs) ? evTs >= cutoffMs : true;
		if (ev.outcome === 'completed') {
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
			uploadedJobs += 1;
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
		mockJobsExcluded,
		completedJobs,
		failedJobs,
		preauthVoidedCount,
		failureRate: totalJobs > 0 ? Number((failedJobs / totalJobs).toFixed(4)) : 0,
		totalPagesPrinted,
		grossSubtotalCents,
		totalTaxCents,
		grossTotalCents,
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
	const fmtMoney = (cents) => `${String(receipt.currency || 'cad').toUpperCase()} $${(Number(cents || 0) / 100).toFixed(2)}`;
	const taxRatePct = (Number(receipt.taxRateBps || 0) / 100).toFixed(2).replace(/\.00$/, '');
	const modeText = `${receipt.isColor ? 'Color' : 'Black & White'}, ${receipt.paperSize === 'legal' ? 'Legal' : 'Letter'}, ${receipt.isDuplex ? 'Double-sided' : 'Single-sided'}`;
	const hasDiscount = Number(receipt.discountCents) > 0;
	const rawSubtotalLine = hasDiscount && Number(receipt.rawSubtotalCents) > 0
		? `<div class="receipt-row"><span>Original Subtotal</span><span>${escapeHtml(fmtMoney(receipt.rawSubtotalCents))}</span></div>`
		: '';
	const discountLine = hasDiscount
		? `<div class="receipt-row receipt-discount"><span>Promo${receipt.voucherCode ? ` (${escapeHtml(receipt.voucherCode)})` : ''}</span><span>-${escapeHtml(fmtMoney(receipt.discountCents))}</span></div>`
		: '';
	const bnLine = receipt.businessTaxId ? `<div class="receipt-row"><span>${escapeHtml(receipt.taxLabel)} #</span><span>${escapeHtml(receipt.businessTaxId)}</span></div>` : '';
	const supportLine = receipt.supportContact ? `<p class="hint">Support: ${escapeHtml(receipt.supportContact)}</p>` : '';
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>InkDrop Receipt ${escapeHtml(receipt.ref)}</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body class="theme-light">
  <main class="card card-upload stack-md receipt-card">
    <div class="text-center stack-sm">
      <h1 class="brand-title">InkDrop</h1>
      <p class="brand-subtitle">Itemized Print Receipt</p>
    </div>
    <div class="receipt-rows">
      <div class="receipt-row"><span>Reference</span><strong>${escapeHtml(receipt.ref)}</strong></div>
      <div class="receipt-row"><span>Date (UTC)</span><span>${escapeHtml(String(receipt.ts || '').replace('T', ' ').slice(0, 19))}</span></div>
      <div class="receipt-row"><span>Document</span><span>${Number(receipt.numPages)} page(s) &times; ${Number(receipt.copies)} cop${Number(receipt.copies) === 1 ? 'y' : 'ies'}</span></div>
      <div class="receipt-row"><span>Options</span><span>${escapeHtml(modeText)}</span></div>
      ${rawSubtotalLine}
      ${discountLine}
      <div class="receipt-row"><span>Subtotal</span><span>${escapeHtml(fmtMoney(receipt.subtotalCents))}</span></div>
      <div class="receipt-row"><span>${escapeHtml(receipt.taxLabel)} (${escapeHtml(taxRatePct)}%${receipt.taxInclusive ? ' incl.' : ''})</span><span>${escapeHtml(fmtMoney(receipt.taxCents))}</span></div>
      <div class="receipt-row receipt-total"><strong>Total</strong><strong>${escapeHtml(fmtMoney(receipt.totalCents))}</strong></div>
      ${bnLine}
    </div>
    <p class="trust-note">Privacy notice: This receipt stores no filename, email, IP address, or print code. Your uploaded file was deleted after printing.</p>
    ${supportLine}
    <div class="row-justify-center no-print">
      <button type="button" class="btn btn-primary" onclick="window.print()">Print / Save PDF</button>
      <a href="/" class="btn btn-soft">Back to Upload</a>
    </div>
  </main>
</body>
</html>`;
	res.setHeader('Cache-Control', 'no-store');
	return res.type('html').send(html);
});

// GET /telemetry -> live zero-PII printer supply, disk & uptime snapshot
app.get('/telemetry', requireAdminOrLocalhost, async (req, res) => {
	const snapshot = await collectTelemetry({
		checkPrinterReadyFn: () => getCachedPrinterReady(),
		uploadsDir,
		kioskId: KIOSK_ID,
		venueName: VENUE_NAME,
		lowTonerPct: HEARTBEAT_LOW_TONER_PCT,
		lowDiskPct: HEARTBEAT_LOW_DISK_PCT,
	});
	res.status(snapshot.status === 'ok' ? 200 : 503).json(snapshot);
});

// POST /voucher/validate -> check single-use promo code and preview discounted GST/total
app.post('/voucher/validate', (req, res) => {
	const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
	if (voucherLimiter.isLimited(clientIp)) {
		return res.status(429).json({ error: 'Too many promo code attempts. Please wait a few minutes and try again.' });
	}
	voucherLimiter.record(clientIp);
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
		const status = await getCachedPrinterReady();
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

	let writtenFilePath = null;
	const stagedPath = req.file.path || null;
	try {
		const fileBuffer = stagedPath ? fs.readFileSync(stagedPath) : req.file.buffer;
		if (!fileBuffer || fileBuffer.length === 0) {
			return res.status(400).json({ error: 'Uploaded file is empty.' });
		}
		let pdfBuffer;
		let numPages;
		let isImage = false;
		const mimetype = String(req.file.mimetype || '').toLowerCase();
		const ext = path.extname(String(req.file.originalname || '')).toLowerCase();
		const looksLikePdf = mimetype === 'application/pdf' || (mimetype === 'application/octet-stream' && ext === '.pdf');
		const looksLikeHeif = isHeifMimeOrExt(mimetype, ext);
		const looksLikeImage = isImageFile(mimetype) || looksLikeHeif || (mimetype === 'application/octet-stream' && ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.heic', '.heif'].includes(ext));

		if (looksLikePdf) {
			if (!hasPdfMagicBytes(fileBuffer)) {
				return res.status(400).json({ error: 'Invalid PDF file header. Please upload a valid PDF document.' });
			}
			pdfBuffer = fileBuffer;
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
			if (looksLikeHeif && !hasHeifMagicBytes(fileBuffer)) {
				return res.status(400).json({ error: 'Invalid HEIC/HEIF file header. Please upload a valid photo or export as JPG/PDF.' });
			}
			isImage = true;
			try {
				pdfBuffer = Buffer.from(await convertImageToPdf(fileBuffer));
			} catch (imgErr) {
				if (looksLikeHeif) {
					return res.status(415).json({
						error: 'This HEIC/HEIF photo uses a codec not yet available on this server. On iPhone, share or save it as JPG or PDF and re-upload.',
					});
				}
				throw imgErr;
			}
			numPages = 1;
		} else if (OFFICE_DOC_EXTS.has(ext)) {
			return res.status(400).json({
				error: 'Office documents (.docx, .xlsx, .pptx, etc.) are not converted directly to protect your layout from font shifts. Please save/export as PDF and re-upload.',
			});
		} else {
			return res.status(400).json({ error: 'Unsupported file type. Please upload a PDF or image (JPG, PNG, WebP, GIF, BMP, HEIC).' });
		}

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

		res.json({ printCode, numPages, originalName, isImage, previewToken });
	} catch (err) {
		if (writtenFilePath) {
			try { if (fs.existsSync(writtenFilePath)) fs.unlinkSync(writtenFilePath); } catch (_) {}
		}
		console.error('Error processing upload:', err);
		res.status(500).json({ error: 'Failed to process file. Is it a valid PDF or image?' });
	} finally {
		if (stagedPath) {
			try { if (fs.existsSync(stagedPath)) fs.unlinkSync(stagedPath); } catch (_) {}
		}
	}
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
			fitMode: normalizeFitMode(req.query.fit),
			orientation: normalizeOrientation(req.query.orient),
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
		if (err && err.code === 'PREVIEW_BUSY') {
			res.setHeader('Retry-After', '2');
			return res.status(429).json({ error: 'Preview renderer is busy. Please retry shortly.' });
		}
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

	const rawPageRange = req.body?.pageRange ?? 'all';
	const parsedRange = parsePageRange(rawPageRange, job.numPages);
	if (!parsedRange.valid) {
		return res.status(400).json({ error: parsedRange.error });
	}
	const rotationDeg = normalizeRotation(req.body?.rotationDeg);
	const fitMode = normalizeFitMode(req.body?.fitMode);
	const orientation = normalizeOrientation(req.body?.orientation);
	const previewConfirmed = Boolean(req.body?.previewConfirmed);
	const tier1Edits = {
		pageRange: parsedRange.normalized,
		selectedPageCount: parsedRange.pageCount,
		rotationDeg,
		fitMode,
		orientation,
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
	let { subtotalCents, taxCents, totalCents, discountCents, effectiveDuplex } = breakdown;
	const rawSubtotalCents = breakdown.rawSubtotalCents ?? subtotalCents;
	let remainderWaivedCents = 0;
	if (appliedVoucher && totalCents > 0 && totalCents < 50) {
		remainderWaivedCents = totalCents;
		discountCents += remainderWaivedCents;
		subtotalCents = 0;
		taxCents = 0;
		totalCents = 0;
	}

	// 100% single-use voucher (or 1-49c remainder auto-waived below Stripe 50c CAD min) -> bypass Stripe
	if (appliedVoucher && totalCents === 0) {
		const voucherPiId = `pi_voucher_${Date.now()}_${rawCode}`;
		const voucherRef = formatPaymentReference(voucherPiId);
		if (!store.redeemVoucher(appliedVoucher.code, { discountCents, paymentReference: voucherRef })) {
			return res.status(409).json({ error: 'This single-use promo code has already been redeemed.' });
		}
		job.paymentIntentId = voucherPiId;
		job.paymentReference = voucherRef;
		job.paid = true;
		job.paidAt = Date.now();
		job.voucherCode = appliedVoucher.code;
		job.printOptions = {
			copies: String(copies),
			isColor: String(isColor),
			paperSize,
			isDuplex: String(effectiveDuplex),
		};
		job.amountBreakdown = { rawSubtotalCents, subtotalCents, taxCents, totalCents, discountCents, remainderWaivedCents };
		writeCodes(codes);
		return res.json({
			paymentIntentId: job.paymentIntentId,
			clientSecret: null,
			freeVoucher: true,
			voucherCode: appliedVoucher.code,
			discountCents,
			remainderWaivedCents,
			waivedRemainderCents: remainderWaivedCents,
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
		job.amountBreakdown = { subtotalCents, taxCents, totalCents, discountCents };
		if (appliedVoucher) job.voucherCode = appliedVoucher.code;
		writeCodes(codes);
		return res.json({
			paymentIntentId: job.paymentIntentId,
			clientSecret: 'mock_client_secret',
			voucherCode: appliedVoucher ? appliedVoucher.code : null,
			discountCents,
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
			const capCheck = checkRequestedCapabilities(printerStatus.capabilities, {
				isColor,
				isDuplex: requestedDuplex && parsedRange.pageCount > 1,
				paperSize,
			});
			if (!capCheck.ok) {
				return res.status(422).json({
					error: `${capCheck.reason} You have not been charged.`,
					unsupportedCapabilities: capCheck.missing,
					printerCapabilities: printerStatus.capabilities,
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
				piAttempt += 1;
			}
		} catch (cancelErr) {
			console.warn('Could not verify/cancel previous PaymentIntent:', cancelErr.message);
		}
	}

	const voucherReservationRef = appliedVoucher ? `res:${rawCode}:${piAttempt}` : null;
	if (appliedVoucher) {
		const reserved = store.redeemVoucher(appliedVoucher.code, {
			discountCents,
			paymentReference: voucherReservationRef,
		});
		if (!reserved) {
			return res.status(409).json({ error: 'This single-use promo code has already been redeemed.' });
		}
	}

	try {
		const idempotencyKey = `inkdrop:${rawCode}:${copies}:${isColor}:${paperSize}:${effectiveDuplex}:${parsedRange.normalized}:${rotationDeg}:${fitMode}:${orientation}:${totalCents}:${piAttempt}`;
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
				subtotalCents: String(subtotalCents),
				taxCents: String(taxCents),
				totalCents: String(totalCents),
				taxLabel: TAX_LABEL,
				taxRateBps: String(TAX_RATE_BPS),
			},
		}, { idempotencyKey });

		// Re-read after await so concurrent uploads/updates are never overwritten
		const latestCodes = readCodes();
		if (!latestCodes[rawCode]) {
			try { await stripe.paymentIntents.cancel(paymentIntent.id); } catch (_) {}
			if (appliedVoucher && voucherReservationRef) {
				store.releaseVoucherReservation(appliedVoucher.code, voucherReservationRef);
			}
			return res.status(404).json({ error: 'Print job expired or was removed.' });
		}
		latestCodes[rawCode].paymentIntentId = paymentIntent.id;
		latestCodes[rawCode].piAttempt = piAttempt;
		latestCodes[rawCode].amountBreakdown = { subtotalCents, taxCents, totalCents, discountCents };
		latestCodes[rawCode].tier1Edits = tier1Edits;
		if (appliedVoucher) {
			latestCodes[rawCode].voucherCode = appliedVoucher.code;
			latestCodes[rawCode].voucherReservationRef = voucherReservationRef;
		}
		writeCodes(latestCodes);

		res.json({
			paymentIntentId: paymentIntent.id,
			clientSecret: paymentIntent.client_secret,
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

		const printOptions = {
			copies: parseInt(copies, 10) || 1,
			paperSize: paperSize === 'legal' ? 'Legal' : 'Letter',
			duplex: isDuplex === 'true' && job.numPages > 1 ? 'DuplexNoTumble' : 'None',
			color: isColor === 'true' ? 'color' : 'monochrome',
		};

		// Prepare PDF + Tier 1 edits first so printedPageCount and duplex are final before IPP Validate-Job
		let pdfBuffer = fs.readFileSync(filePath);
		if (job.isImage && printOptions.paperSize === 'Legal') {
			pdfBuffer = await refitPdfForPaper(pdfBuffer, 'legal');
		}
		let printedPageCount = Number(job.numPages) || 1;
		if (job.tier1Edits) {
			const edited = await applyTier1EditsToPdf(pdfBuffer, {
				pageRange: job.tier1Edits.pageRange,
				rotationDeg: job.tier1Edits.rotationDeg,
				fitMode: job.tier1Edits.fitMode,
				orientation: job.tier1Edits.orientation,
				paperSize: printOptions.paperSize,
			});
			pdfBuffer = edited.buffer;
			printedPageCount = edited.pageCount;
			if (printedPageCount <= 1 && printOptions.duplex !== 'None') {
				printOptions.duplex = 'None';
			}
		}

		const opaqueJobName = `InkDrop-${verifiedPaymentRef || rawCode}`;
		// Pre-flight IPP Validate-Job (0x0004) in IPP mode using final computed printOptions
		if (getPrinterConfig().mode === 'ipp') {
			const validation = await validatePrintJob({
				jobName: opaqueJobName,
				printOptions,
			});
			if (!validation.valid) {
				throw new Error(validation.reason || 'Printer rejected requested print options.');
			}
			if (validation.substituted) {
				const err = new Error('Printer would substitute requested print options (IPP 0x0001/0x0002).');
				err.code = 'IPP_SUBSTITUTED_ATTRS';
				throw err;
			}
		}
		const printResult = await sendPrintJob(pdfBuffer, {
			jobName: opaqueJobName,
			printOptions,
		});
		printDispatched = true;
		if (getPrinterConfig().mode === 'ipp') {
			if (printResult.substituted) {
				const err = new Error('Printer substituted requested print options (IPP 0x0001/0x0002).');
				err.code = 'IPP_SUBSTITUTED_ATTRS';
				throw err;
			}
			await pollIppJobCompletion(printResult.jobId);
		}

		// Capture authorized manual-capture PaymentIntent only after print submission succeeds
		if (needsCapture) {
			await stripe.paymentIntents.capture(job.paymentIntentId);
		}

		const amountBreakdown = job.amountBreakdown || null;
		if (job.voucherCode && !isVoucherPi) {
			const dCents = amountBreakdown ? amountBreakdown.discountCents || 0 : 0;
			if (!store.finalizeVoucherPaymentRef(job.voucherCode, {
				expectedRef: job.voucherReservationRef || null,
				paymentReference: verifiedPaymentRef,
				discountCents: dCents,
			})) {
				store.redeemVoucher(job.voucherCode, {
					discountCents: dCents,
					paymentReference: verifiedPaymentRef,
				});
			}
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
			mock: Boolean(isMockPi || MOCK_PAYMENTS),
			isVoucher: Boolean(isVoucherPi),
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
		// Release authorization only if printing failed BEFORE spooling dispatch
		let paymentVoided = false;
		if (!printDispatched && needsCapture && job.paymentIntentId) {
			try {
				await stripe.paymentIntents.cancel(job.paymentIntentId);
				paymentVoided = true;
				const failCodes = readCodes();
				if (failCodes[rawCode]) {
					failCodes[rawCode].paymentAuthorized = false;
					failCodes[rawCode].piAttempt = (Number.isInteger(failCodes[rawCode].piAttempt) ? failCodes[rawCode].piAttempt : 0) + 1;
					writeCodes(failCodes);
				}
			} catch (cancelErr) {
				console.error('Failed to cancel uncaptured PaymentIntent after print failure:', cancelErr.message);
			}
		} else if (printDispatched && needsCapture && job.paymentIntentId) {
			unlinkJobFile(job, 'printed');
			const captureCodes = readCodes();
			if (captureCodes[rawCode]) {
				captureCodes[rawCode].printed = true;
				captureCodes[rawCode].capturePending = true;
				captureCodes[rawCode].printedAt = Date.now();
				captureCodes[rawCode].lastCaptureError = String(err?.message || 'capture_failed').slice(0, 200);
				writeCodes(captureCodes);
			}
			recordPilotMetric({ outcome: 'capture_pending', numPages: job.numPages, protocol: getPrinterConfig().mode });
			console.error('Post-dispatch capture error (NOT voided):', err);
			return res.status(500).json({
				error: 'Your document was sent to the printer, but finalizing payment hit a temporary issue. Please keep your payment reference — do not reprint.',
				paymentVoided: false,
				printDispatched: true,
				capturePending: true,
				paymentReference: verifiedPaymentRef,
				supportContact: SUPPORT_CONTACT,
			});
		}
		if (!printDispatched) clearPrinterStatusCache();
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
				job.paymentAuthorized = false;
				job.preauthVoidedAt = nowMs;
				job.lastPaymentEvent = 'preauth_auto_voided';
				recordDeletionAudit('preauth_auto_voided', {
					ageMinutes: Math.max(0, Math.round((nowMs - anchorTs) / 60000)),
				});
				recordPilotMetric({ outcome: 'preauth_voided' });
				const fresh = readCodes()[code];
				if (fresh && fresh.paymentIntentId === job.paymentIntentId) {
					fresh.paymentAuthorized = false;
					fresh.preauthVoidedAt = nowMs;
					fresh.lastPaymentEvent = 'preauth_auto_voided';
					store.upsertJob(code, fresh);
				}
				voided += 1;
				changed = true;
			}
		} catch (err) {
			console.warn('Stuck pre-auth sweep warning:', err.message);
		}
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
			checkPrinterReadyFn: () => getCachedPrinterReady(),
			uploadsDir,
			kioskId: KIOSK_ID,
			venueName: VENUE_NAME,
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
	app,
	store,
	parsePromoVouchers,
	calculateAmountCents,
	sanitizeOriginalName,
	hasPdfMagicBytes,
	hasHeifMagicBytes,
	cleanupExpiredJobs,
	sweepStuckPreAuths,
	clearPrinterStatusCache,
	checkRequestedCapabilities,
	pollIppJobCompletion,
	recordReceipt,
	findReceiptByRef,
	convertImageToPdf,
	fitImageToPaper,
	refitPdfForPaper,
	formatPaymentReference,
};

// Phase 2 roadmap: sandboxed LibreOffice conversion for .docx/.pptx/.odt/.rtf gated behind True-to-Paper Preview confirmation.
// Explicitly skipped for now: .pages, .html, and raw .xlsx.

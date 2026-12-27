'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const sharp = require('sharp');
const { PDFDocument, degrees } = require('pdf-lib');

const execFileAsync = promisify(execFile);

// Bound sharp worker concurrency on constrained edge devices (Pi / Termux / N100)
if (typeof sharp.concurrency === 'function') {
	sharp.concurrency(1);
}

const MAX_PREVIEW_CONCURRENCY = Math.max(1, parseInt(process.env.MAX_PREVIEW_CONCURRENCY || '2', 10) || 2);
const MAX_PREVIEW_QUEUE = Math.max(1, parseInt(process.env.MAX_PREVIEW_QUEUE || '8', 10) || 8);
let activeRasterizers = 0;
const rasterizerQueue = [];

function acquireRasterizerSlot() {
	if (activeRasterizers < MAX_PREVIEW_CONCURRENCY) {
		activeRasterizers += 1;
		return Promise.resolve();
	}
	if (rasterizerQueue.length >= MAX_PREVIEW_QUEUE) {
		const err = new Error('Preview renderer is busy. Please try again in a moment.');
		err.code = 'PREVIEW_BUSY';
		return Promise.reject(err);
	}
	return new Promise((resolve) => {
		rasterizerQueue.push(resolve);
	});
}

function releaseRasterizerSlot() {
	if (rasterizerQueue.length > 0) {
		const next = rasterizerQueue.shift();
		next();
		return;
	}
	activeRasterizers = Math.max(0, activeRasterizers - 1);
}

const VALID_ROTATIONS = new Set([0, 90, 180, 270]);
const VALID_FIT_MODES = new Set(['fit', 'fill']);
const VALID_ORIENTATIONS = new Set(['auto', 'portrait', 'landscape']);

function generatePreviewToken() {
	return crypto.randomBytes(16).toString('hex');
}

function timingSafeTokenMatch(expected, provided) {
	if (!expected || !provided) return false;
	const a = Buffer.from(String(expected), 'utf8');
	const b = Buffer.from(String(provided), 'utf8');
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

function normalizeRotation(raw) {
	const num = Number(raw);
	if (!Number.isFinite(num)) return 0;
	const norm = ((Math.round(num / 90) * 90) % 360 + 360) % 360;
	return VALID_ROTATIONS.has(norm) ? norm : 0;
}

function normalizeFitMode(raw) {
	const v = String(raw || '').trim().toLowerCase();
	return VALID_FIT_MODES.has(v) ? v : 'fit';
}

function normalizeOrientation(raw) {
	const v = String(raw || '').trim().toLowerCase();
	return VALID_ORIENTATIONS.has(v) ? v : 'auto';
}

/**
 * Parse a human page range string (e.g., "All", "", "1-2, 4") into sorted unique
 * 1-based page numbers bounded by totalPages.
 */
function parsePageRange(rawRange, totalPages) {
	const total = Math.max(1, Math.floor(Number(totalPages) || 1));
	const text = String(rawRange ?? '').trim();
	if (!text || text.toLowerCase() === 'all') {
		return {
			valid: true,
			normalized: 'all',
			pages: Array.from({ length: total }, (_, i) => i + 1),
			pageCount: total,
		};
	}

	const parts = text.split(',').map((s) => s.trim()).filter(Boolean);
	if (parts.length === 0) {
		return { valid: false, error: 'Enter a valid page range (for example: All or 1-2, 4).' };
	}

	const pageSet = new Set();
	for (const part of parts) {
		const singleMatch = /^(\d+)$/.exec(part);
		const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(part);
		if (singleMatch) {
			const p = Number(singleMatch[1]);
			if (!Number.isInteger(p) || p < 1 || p > total) {
				return { valid: false, error: `Page ${part} is out of range (1-${total}).` };
			}
			pageSet.add(p);
		} else if (rangeMatch) {
			const start = Number(rangeMatch[1]);
			const end = Number(rangeMatch[2]);
			if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < 1 || start > end || end > total) {
				return { valid: false, error: `Page range "${part}" is invalid for a ${total}-page document.` };
			}
			for (let p = start; p <= end; p += 1) pageSet.add(p);
		} else {
			return { valid: false, error: `Invalid page range token "${part}". Use numbers like 1-2, 4 or All.` };
		}
	}

	const pages = Array.from(pageSet).sort((a, b) => a - b);
	return {
		valid: true,
		normalized: pages.join(','),
		pages,
		pageCount: pages.length,
	};
}

/**
 * Fallback placeholder PNG rendered via sharp when pdftoppm is unavailable.
 */
async function renderFallbackPagePng({ pageNumber, totalPages, widthPx = 420, heightPx = 544 }) {
	const safeW = Math.max(200, Math.min(800, Math.round(widthPx)));
	const safeH = Math.max(200, Math.min(1000, Math.round(heightPx)));
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${safeH}" viewBox="0 0 ${safeW} ${safeH}">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <rect x="24" y="24" width="${safeW - 48}" height="${safeH - 48}" fill="#f8fafc" stroke="#cbd5e1" stroke-dasharray="6 4" stroke-width="2" rx="6"/>
  <text x="50%" y="46%" text-anchor="middle" font-family="sans-serif" font-size="22" font-weight="700" fill="#334155">Page ${Number(pageNumber)} of ${Number(totalPages)}</text>
  <text x="50%" y="54%" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#64748b">Paper-frame preview (PDF rasterizer unavailable)</text>
</svg>`;
	return sharp(Buffer.from(svg)).png().toBuffer();
}

/**
 * Render a single page of a job PDF to a bounded PNG preview buffer.
 * Zero persistent preview files are left on disk (ephemeral temp dir removed in finally).
 */
async function renderPdfPagePreview({
	filePath,
	pageNumber = 1,
	totalPages = 1,
	rotationDeg = 0,
	fitMode = 'fit',
	orientation = 'auto',
	paperSize = 'letter',
	maxWidthPx = 520,
}) {
	const rot = normalizeRotation(rotationDeg);
	const fit = normalizeFitMode(fitMode);
	const orient = normalizeOrientation(orientation);
	const isLegal = String(paperSize || '').toLowerCase() === 'legal';
	const baseW = isLegal ? 510 : 510;
	const baseH = isLegal ? 840 : 660;
	const targetW = orient === 'landscape' ? baseH : baseW;
	const targetH = orient === 'landscape' ? baseW : baseH;
	const outW = Math.min(targetW, maxWidthPx);
	const outH = Math.round((targetH / targetW) * outW);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-prev-'));
	const outPrefix = path.join(tmpDir, 'page');
	let slotAcquired = false;
	try {
		await acquireRasterizerSlot();
		slotAcquired = true;
		await execFileAsync('pdftoppm', [
			'-png',
			'-r', '72',
			'-f', String(pageNumber),
			'-l', String(pageNumber),
			'-singlefile',
			filePath,
			outPrefix,
		], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });

		const renderedPath = `${outPrefix}.png`;
		if (!fs.existsSync(renderedPath)) {
			return await renderFallbackPagePng({ pageNumber, totalPages, widthPx: outW, heightPx: outH });
		}
		const rawBuf = fs.readFileSync(renderedPath);
		return await sharp(rawBuf, { limitInputPixels: 25 * 1000 * 1000 })
			.rotate(rot || undefined)
			.resize(outW, outH, {
				fit: fit === 'fill' ? 'cover' : 'contain',
				background: { r: 255, g: 255, b: 255, alpha: 1 },
			})
			.png({ compressionLevel: 6 })
			.toBuffer();
	} catch (err) {
		if (err && err.code === 'PREVIEW_BUSY') throw err;
		return await renderFallbackPagePng({ pageNumber, totalPages, widthPx: outW, heightPx: outH });
	} finally {
		if (slotAcquired) releaseRasterizerSlot();
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
	}
}

/**
 * Apply Tier 1 print-edit controls (pageRange subset + 90° rotation) to a PDF buffer
 * right before spooling to the printer. Leaves the original buffer untouched when no edits apply.
 */
async function applyTier1EditsToPdf(pdfBuffer, { pageRange = 'all', rotationDeg = 0, fitMode = 'fit', orientation = 'auto', paperSize = 'letter' } = {}) {
	const rot = normalizeRotation(rotationDeg);
	const fit = normalizeFitMode(fitMode);
	const orient = normalizeOrientation(orientation);
	const srcDoc = await PDFDocument.load(pdfBuffer);
	const totalPages = srcDoc.getPageCount();
	const parsed = parsePageRange(pageRange, totalPages);
	if (!parsed.valid) {
		throw new Error(parsed.error);
	}
	const isFullRange = parsed.pageCount === totalPages;
	if (isFullRange && rot === 0 && fit === 'fit' && orient === 'auto') {
		return { buffer: pdfBuffer, selectedPages: parsed.pages, pageCount: totalPages };
	}

	const baseW = 612;
	const baseH = String(paperSize || 'letter').toLowerCase() === 'legal' ? 1008 : 792;
	const outDoc = await PDFDocument.create();
	const indices = parsed.pages.map((p) => p - 1);

	for (const idx of indices) {
		const srcPage = srcDoc.getPage(idx);
		const { width: srcW, height: srcH } = srcPage.getSize();
		const baseAngle = srcPage.getRotation().angle || 0;
		const totalAngle = (baseAngle + rot) % 360;
		const swapAxes = totalAngle === 90 || totalAngle === 270;
		const effW = swapAxes ? srcH : srcW;
		const effH = swapAxes ? srcW : srcH;

		let orientExtra = 0;
		if (orient === 'portrait' && effW > effH) orientExtra = 90;
		else if (orient === 'landscape' && effH > effW) orientExtra = 90;

		if (fit === 'fill') {
			const targetLandscape = orient === 'landscape' || (orient === 'auto' && effW > effH);
			const targetW = targetLandscape ? baseH : baseW;
			const targetH = targetLandscape ? baseW : baseH;
			const [embedded] = await outDoc.embedPdf(srcDoc, [idx]);
			const page = outDoc.addPage([targetW, targetH]);
			const scale = Math.max(targetW / srcW, targetH / srcH);
			const drawW = srcW * scale;
			const drawH = srcH * scale;
			page.drawPage(embedded, {
				x: (targetW - drawW) / 2,
				y: (targetH - drawH) / 2,
				width: drawW,
				height: drawH,
			});
			if (rot !== 0 || orientExtra !== 0) {
				page.setRotation(degrees((rot + orientExtra) % 360));
			}
		} else {
			const [copied] = await outDoc.copyPages(srcDoc, [idx]);
			const finalAngle = (baseAngle + rot + orientExtra) % 360;
			if (finalAngle !== baseAngle) {
				copied.setRotation(degrees(finalAngle));
			}
			outDoc.addPage(copied);
		}
	}

	const outBytes = await outDoc.save();
	return {
		buffer: Buffer.from(outBytes),
		selectedPages: parsed.pages,
		pageCount: parsed.pageCount,
	};
}

module.exports = {
	generatePreviewToken,
	timingSafeTokenMatch,
	normalizeRotation,
	normalizeFitMode,
	normalizeOrientation,
	parsePageRange,
	renderPdfPagePreview,
	applyTier1EditsToPdf,
};

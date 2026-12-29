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
	try {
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
	} catch (_) {
		return await renderFallbackPagePng({ pageNumber, totalPages, widthPx: outW, heightPx: outH });
	} finally {
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
	}
}

/**
 * Apply Tier 1 print-edit controls (pageRange subset + 90° rotation) to a PDF buffer
 * right before spooling to the printer. Leaves the original buffer untouched when no edits apply.
 */
async function applyTier1EditsToPdf(pdfBuffer, { pageRange = 'all', rotationDeg = 0 } = {}) {
	const rot = normalizeRotation(rotationDeg);
	const srcDoc = await PDFDocument.load(pdfBuffer);
	const totalPages = srcDoc.getPageCount();
	const parsed = parsePageRange(pageRange, totalPages);
	if (!parsed.valid) {
		throw new Error(parsed.error);
	}
	const isFullRange = parsed.pageCount === totalPages;
	if (isFullRange && rot === 0) {
		return { buffer: pdfBuffer, selectedPages: parsed.pages, pageCount: totalPages };
	}

	const outDoc = await PDFDocument.create();
	const indices = parsed.pages.map((p) => p - 1);
	const copiedPages = await outDoc.copyPages(srcDoc, indices);
	for (const page of copiedPages) {
		if (rot !== 0) {
			const currentAngle = page.getRotation().angle || 0;
			page.setRotation(degrees((currentAngle + rot) % 360));
		}
		outDoc.addPage(page);
	}
	const outBytes = await outDoc.save();
	return {
		buffer: Buffer.from(outBytes),
		selectedPages: parsed.pages,
		pageCount: parsed.pageCount,
	};
}

const PHOTO_PRINT_SIZES = {
	'4x6': { widthIn: 4, heightIn: 6 },
	'5x7': { widthIn: 5, heightIn: 7 },
	'6x8': { widthIn: 6, heightIn: 8 },
};
const PASSPORT_CA_IN = { widthIn: 50 / 25.4, heightIn: 70 / 25.4 };

/**
 * Auto-crop an 8.5x11 carrier PDF (or pre-rasterized PNG buffer) to 4x6 thermal
 * shipping label output at 203 or 300 DPI. Strictly removes temp dir in finally.
 */
async function cropShippingLabel(pdfBuffer, { dpi = 203, sourcePngBuffer = null } = {}) {
	const safeDpi = Number(dpi) === 300 ? 300 : 203;
	const widthPx = Math.round(4 * safeDpi);
	const heightPx = Math.round(6 * safeDpi);
	const pageW = 288; // 4 in * 72 pt/in
	const pageH = 432; // 6 in * 72 pt/in

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-lbl-'));
	try {
		let pngBuffer = null;
		if (Buffer.isBuffer(sourcePngBuffer) && sourcePngBuffer.length > 0) {
			pngBuffer = await sharp(sourcePngBuffer, { limitInputPixels: 40_000_000 })
				.rotate()
				.resize(widthPx, heightPx, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
				.png({ compressionLevel: 6 })
				.toBuffer();
		} else if (Buffer.isBuffer(pdfBuffer) && pdfBuffer.length > 0) {
			const srcPdfPath = path.join(tmpDir, 'src.pdf');
			const outPrefix = path.join(tmpDir, 'lbl');
			fs.writeFileSync(srcPdfPath, pdfBuffer);
			try {
				await execFileAsync('pdftoppm', [
					'-png',
					'-r', String(safeDpi),
					'-f', '1',
					'-l', '1',
					'-singlefile',
					srcPdfPath,
					outPrefix,
				], { timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
				const renderedPath = `${outPrefix}.png`;
				if (fs.existsSync(renderedPath)) {
					const rawPng = fs.readFileSync(renderedPath);
					pngBuffer = await sharp(rawPng, { limitInputPixels: 40_000_000 })
						.trim({ threshold: 10 })
						.resize(widthPx, heightPx, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
						.png({ compressionLevel: 6 })
						.toBuffer();
				}
			} catch (_) {
				// pdftoppm unavailable — fall through to vector pdf-lib 4x6 refit below
			}
		}

		const outDoc = await PDFDocument.create();
		const outPage = outDoc.addPage([pageW, pageH]);
		if (pngBuffer) {
			const embeddedImg = await outDoc.embedPng(pngBuffer);
			outPage.drawImage(embeddedImg, { x: 0, y: 0, width: pageW, height: pageH });
		} else if (Buffer.isBuffer(pdfBuffer) && pdfBuffer.length > 0) {
			const srcDoc = await PDFDocument.load(pdfBuffer);
			const srcFirstPage = srcDoc.getPage(0);
			if (srcFirstPage.node.Contents()) {
				const [srcPage] = await outDoc.embedPages([srcFirstPage]);
				const { width: sw, height: sh } = srcPage.size();
				const scale = Math.min(pageW / sw, pageH / sh);
				const dw = sw * scale;
				const dh = sh * scale;
				outPage.drawPage(srcPage, {
					x: (pageW - dw) / 2,
					y: (pageH - dh) / 2,
					width: dw,
					height: dh,
				});
			}
		} else {
			throw new Error('cropShippingLabel requires either pdfBuffer or sourcePngBuffer.');
		}
		const outPdfBuffer = Buffer.from(await outDoc.save());
		return {
			pdfBuffer: outPdfBuffer,
			pngBuffer,
			widthPx,
			heightPx,
			dpi: safeDpi,
			pagePt: { width: pageW, height: pageH },
		};
	} finally {
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
	}
}

/**
 * Crop a photo to 4x6, 5x7, 6x8 (or Canadian 50x70mm passport preset) at target DPI,
 * returning a low-DPI warning if the source image lacks sufficient resolution.
 */
async function cropPhotoForSize(imageBuffer, { size = '4x6', dpi = 300, minDpi = 150, passport = false } = {}) {
	if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
		throw new Error('cropPhotoForSize requires a non-empty imageBuffer.');
	}
	const key = String(size || '4x6').trim().toLowerCase();
	const dims = passport ? PASSPORT_CA_IN : PHOTO_PRINT_SIZES[key];
	if (!dims) {
		throw new Error(`Unsupported photo size "${size}". Use 4x6, 5x7, or 6x8.`);
	}
	const safeDpi = Math.max(72, Math.min(600, parseInt(dpi, 10) || 300));
	const targetWPx = Math.round(dims.widthIn * safeDpi);
	const targetHPx = Math.round(dims.heightIn * safeDpi);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-pho-'));
	try {
		const img = sharp(imageBuffer, { limitInputPixels: 40_000_000 }).rotate();
		const meta = await img.metadata();
		const srcW = Number(meta.width) || 0;
		const srcH = Number(meta.height) || 0;
		if (srcW < 1 || srcH < 1) {
			throw new Error('Could not read source image dimensions.');
		}
		const effectiveDpi = Math.min(srcW / dims.widthIn, srcH / dims.heightIn);
		const lowDpiWarning = effectiveDpi < minDpi;
		const buffer = await img
			.resize(targetWPx, targetHPx, { fit: 'cover', position: 'centre' })
			.png({ compressionLevel: 6 })
			.toBuffer();

		return {
			buffer,
			size: passport ? 'passport-50x70mm' : key,
			dpi: safeDpi,
			effectiveDpi: Math.round(effectiveDpi),
			widthPx: targetWPx,
			heightPx: targetHPx,
			lowDpiWarning,
			warningMessage: lowDpiWarning
				? `Low resolution (${Math.round(effectiveDpi)} DPI effective; recommended >= ${minDpi} DPI). Print may appear blurry.`
				: null,
			passport: Boolean(passport),
		};
	} finally {
		try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
	}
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
	cropShippingLabel,
	cropPhotoForSize,
};

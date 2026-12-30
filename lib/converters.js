'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const sharp = require('sharp');
const {
	hasPdfMagicBytes,
	hasTiffMagicBytes,
	hasOle2MagicBytes,
	hasRtfMagicBytes,
	validateZipContainer,
	isValidUtf8Text,
	LIBREOFFICE_ZIP_EXTS,
	LIBREOFFICE_OLE2_EXTS,
	LIBREOFFICE_RTF_EXTS,
	LIBREOFFICE_EXTS,
} = require('./edgeStorage');

// Safe bounds tuned for Raspberry Pi 5 / Android Termux edge nodes
const MAX_CONVERTED_PAGES = Math.max(1, parseInt(process.env.MAX_CONVERTED_PAGES || '100', 10) || 100);
const MAX_CONVERTED_PDF_BYTES = Math.max(1, parseInt(process.env.MAX_CONVERTED_PDF_MB || '25', 10) || 25) * 1024 * 1024;
const LIBREOFFICE_TIMEOUT_MS = Math.max(5000, parseInt(process.env.LIBREOFFICE_TIMEOUT_MS || '30000', 10) || 30000);
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_TEXT_CHARS = 500_000;
const MAX_CSV_ROWS = 500;
const MAX_CSV_COLS = 20;

const PAPER_SIZES_PT = {
	letter: { width: 612, height: 792 },
	legal: { width: 612, height: 1008 },
};

class ConversionError extends Error {
	constructor(message, { statusCode = 400, errorCode = 'CONVERSION_FAILED' } = {}) {
		super(message);
		this.name = 'ConversionError';
		this.statusCode = statusCode;
		this.errorCode = errorCode;
	}
}

// Normalize Unicode text to WinAnsi-safe ASCII/Latin-1 for pdf-lib StandardFonts
function sanitizePdfText(raw) {
	return String(raw || '')
		.replace(/^\uFEFF/, '')
		.replace(/\r\n?/g, '\n')
		.replace(/\t/g, '    ')
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2013\u2014]/g, '-')
		.replace(/\u2026/g, '...')
		.replace(/\u2022/g, '*')
		.replace(/\u00A0/g, ' ')
		.replace(/[^\x0A\x20-\x7E\xA1-\xFF]/g, '?');
}

function getPaperRect(paperSize = 'letter', landscape = false) {
	const base = PAPER_SIZES_PT[String(paperSize || 'letter').toLowerCase()] || PAPER_SIZES_PT.letter;
	return landscape
		? { width: base.height, height: base.width }
		: { width: base.width, height: base.height };
}

function wrapLineToWidth(line, font, fontSize, maxWidth) {
	if (!line) return [''];
	if (font.widthOfTextAtSize(line, fontSize) <= maxWidth) return [line];

	const out = [];
	const words = line.split(/(\s+)/);
	let current = '';

	for (const token of words) {
		if (!token) continue;
		const candidate = current + token;
		if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
			current = candidate;
			continue;
		}
		if (current.trim().length > 0) {
			out.push(current.trimEnd());
			current = token.trimStart();
		} else {
			current = token;
		}
		// Hard-wrap single overly long tokens (e.g. URLs or unbroken strings)
		while (current && font.widthOfTextAtSize(current, fontSize) > maxWidth) {
			let cut = Math.max(1, Math.floor((current.length * maxWidth) / Math.max(1, font.widthOfTextAtSize(current, fontSize))));
			while (cut > 1 && font.widthOfTextAtSize(current.slice(0, cut), fontSize) > maxWidth) cut -= 1;
			while (cut < current.length && font.widthOfTextAtSize(current.slice(0, cut + 1), fontSize) <= maxWidth) cut += 1;
			out.push(current.slice(0, cut));
			current = current.slice(cut);
		}
	}
	if (current.length > 0 || out.length === 0) out.push(current);
	return out;
}

// 1. Plain Text (.txt) -> PDF (pure Node via pdf-lib)
async function convertTextToPdf(buffer, opts = {}) {
	if (!isValidUtf8Text(buffer)) {
		throw new ConversionError('Invalid plain-text file. Please upload a valid UTF-8 text file.', {
			statusCode: 400,
			errorCode: 'INVALID_FILE_HEADER',
		});
	}
	const maxPages = opts.maxPages || MAX_CONVERTED_PAGES;
	const raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
	if (raw.length > MAX_TEXT_CHARS) {
		throw new ConversionError(`Text file exceeds the ${MAX_TEXT_CHARS.toLocaleString()} character limit.`, {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}

	const text = sanitizePdfText(raw);
	const { width, height } = getPaperRect(opts.paperSize, false);
	const margin = 48;
	const fontSize = 10;
	const lineHeight = 14;
	const maxWidth = width - margin * 2;

	const pdfDoc = await PDFDocument.create();
	const font = await pdfDoc.embedFont(StandardFonts.Courier);

	const wrappedLines = [];
	for (const paragraph of text.split('\n')) {
		for (const wl of wrapLineToWidth(paragraph, font, fontSize, maxWidth)) {
			wrappedLines.push(wl);
		}
	}

	const linesPerPage = Math.max(1, Math.floor((height - margin * 2) / lineHeight));
	const totalPages = Math.max(1, Math.ceil(wrappedLines.length / linesPerPage));
	if (totalPages > maxPages) {
		throw new ConversionError(`Converted document exceeds the ${maxPages}-page limit.`, {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}

	for (let p = 0; p < totalPages; p += 1) {
		const page = pdfDoc.addPage([width, height]);
		const slice = wrappedLines.slice(p * linesPerPage, (p + 1) * linesPerPage);
		let y = height - margin - fontSize;
		for (const line of slice) {
			if (line) {
				page.drawText(line, { x: margin, y, size: fontSize, font, color: rgb(0.08, 0.08, 0.1) });
			}
			y -= lineHeight;
		}
	}

	const pdfBuffer = Buffer.from(await pdfDoc.save());
	return { pdfBuffer, numPages: totalPages };
}

// RFC-4180 aware CSV / TSV parser
function parseDelimitedText(text, delimiter = ',') {
	const rows = [];
	let row = [];
	let field = '';
	let inQuotes = false;

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
		} else if (ch === '"' && field.length === 0) {
			inQuotes = true;
		} else if (ch === delimiter) {
			row.push(field);
			field = '';
		} else if (ch === '\n') {
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else if (ch === '\r') {
			if (text[i + 1] === '\n') i += 1;
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else {
			field += ch;
		}
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field);
		rows.push(row);
	}
	return rows.filter((r) => r.some((cell) => String(cell || '').trim().length > 0));
}

function truncateToWidth(text, font, fontSize, maxWidth) {
	const clean = String(text || '').replace(/\n+/g, ' ').trim();
	if (!clean || font.widthOfTextAtSize(clean, fontSize) <= maxWidth) return clean;
	const ellipsis = '...';
	const ellipsisW = font.widthOfTextAtSize(ellipsis, fontSize);
	let lo = 0;
	let hi = clean.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (font.widthOfTextAtSize(clean.slice(0, mid), fontSize) + ellipsisW <= maxWidth) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	return lo > 0 ? `${clean.slice(0, lo)}${ellipsis}` : ellipsis;
}

// 2. Tabular CSV / TSV (.csv, .tsv) -> PDF (pure Node via pdf-lib)
async function convertDelimitedToPdf(buffer, opts = {}) {
	if (!isValidUtf8Text(buffer)) {
		throw new ConversionError('Invalid CSV/TSV file. Please upload a valid UTF-8 delimited file.', {
			statusCode: 400,
			errorCode: 'INVALID_FILE_HEADER',
		});
	}
	const delimiter = opts.delimiter || ',';
	const maxPages = opts.maxPages || MAX_CONVERTED_PAGES;
	const maxRows = opts.maxRows || MAX_CSV_ROWS;
	const maxCols = opts.maxCols || MAX_CSV_COLS;

	const raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
	if (raw.length > MAX_TEXT_CHARS) {
		throw new ConversionError(`Delimited file exceeds the ${MAX_TEXT_CHARS.toLocaleString()} character limit.`, {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}

	const allRows = parseDelimitedText(raw.replace(/^\uFEFF/, ''), delimiter)
		.map((r) => r.map((cell) => sanitizePdfText(cell)));
	if (allRows.length === 0) {
		throw new ConversionError('CSV/TSV file contains no printable rows.', {
			statusCode: 400,
			errorCode: 'INVALID_FILE_HEADER',
		});
	}

	const truncatedRows = allRows.length > maxRows;
	const rows = allRows.slice(0, maxRows);
	const rawColCount = rows.reduce((m, r) => Math.max(m, r.length), 1);
	const truncatedCols = rawColCount > maxCols;
	const colCount = Math.min(rawColCount, maxCols);

	const landscape = colCount >= 6;
	const { width, height } = getPaperRect(opts.paperSize, landscape);
	const margin = 36;
	const fontSize = colCount >= 10 ? 7.5 : 8.5;
	const rowHeight = 18;
	const tableWidth = width - margin * 2;
	const colWidth = tableWidth / colCount;
	const cellPad = 4;

	const pdfDoc = await PDFDocument.create();
	const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
	const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

	const headerRow = rows[0];
	const dataRows = rows.slice(1);
	const rowsPerPage = Math.max(1, Math.floor((height - margin * 2 - rowHeight - 16) / rowHeight));
	const totalPages = Math.max(1, Math.ceil(Math.max(1, dataRows.length) / rowsPerPage));
	if (totalPages > maxPages) {
		throw new ConversionError(`Converted spreadsheet exceeds the ${maxPages}-page limit.`, {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}

	const drawRow = (page, yTop, cells, { isHeader = false, shade = false } = {}) => {
		if (isHeader) {
			page.drawRectangle({ x: margin, y: yTop - rowHeight, width: tableWidth, height: rowHeight, color: rgb(0.91, 0.93, 0.96) });
		} else if (shade) {
			page.drawRectangle({ x: margin, y: yTop - rowHeight, width: tableWidth, height: rowHeight, color: rgb(0.97, 0.98, 0.99) });
		}
		const f = isHeader ? fontBold : fontRegular;
		for (let c = 0; c < colCount; c += 1) {
			const cellX = margin + c * colWidth;
			page.drawRectangle({
				x: cellX,
				y: yTop - rowHeight,
				width: colWidth,
				height: rowHeight,
				borderColor: rgb(0.82, 0.85, 0.89),
				borderWidth: 0.5,
			});
			const val = truncateToWidth(cells[c] || '', f, fontSize, Math.max(8, colWidth - cellPad * 2));
			if (val) {
				page.drawText(val, {
					x: cellX + cellPad,
					y: yTop - rowHeight + (rowHeight - fontSize) / 2 + 1,
					size: fontSize,
					font: f,
					color: rgb(0.1, 0.12, 0.15),
				});
			}
		}
	};

	for (let p = 0; p < totalPages; p += 1) {
		const page = pdfDoc.addPage([width, height]);
		let y = height - margin;
		drawRow(page, y, headerRow, { isHeader: true });
		y -= rowHeight;

		const slice = dataRows.slice(p * rowsPerPage, (p + 1) * rowsPerPage);
		for (let i = 0; i < slice.length; i += 1) {
			drawRow(page, y, slice[i], { shade: i % 2 === 1 });
			y -= rowHeight;
		}

		const footerParts = [`Page ${p + 1} of ${totalPages}`];
		if (p === totalPages - 1 && (truncatedRows || truncatedCols)) {
			footerParts.push(`Display capped at ${maxRows} rows x ${maxCols} columns`);
		}
		page.drawText(footerParts.join('  |  '), {
			x: margin,
			y: margin - 14,
			size: 7.5,
			font: fontRegular,
			color: rgb(0.42, 0.46, 0.52),
		});
	}

	const pdfBuffer = Buffer.from(await pdfDoc.save());
	return { pdfBuffer, numPages: totalPages };
}

// 3. Markdown (.md) -> formatted PDF (pure Node via pdf-lib)
async function convertMarkdownToPdf(buffer, opts = {}) {
	if (!isValidUtf8Text(buffer)) {
		throw new ConversionError('Invalid Markdown file. Please upload a valid UTF-8 Markdown file.', {
			statusCode: 400,
			errorCode: 'INVALID_FILE_HEADER',
		});
	}
	const maxPages = opts.maxPages || MAX_CONVERTED_PAGES;
	const raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
	if (raw.length > MAX_TEXT_CHARS) {
		throw new ConversionError(`Markdown file exceeds the ${MAX_TEXT_CHARS.toLocaleString()} character limit.`, {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}

	const text = sanitizePdfText(raw);
	const { width, height } = getPaperRect(opts.paperSize, false);
	const margin = 52;
	const maxWidth = width - margin * 2;

	const pdfDoc = await PDFDocument.create();
	const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
	const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
	const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);

	let page = pdfDoc.addPage([width, height]);
	let y = height - margin;

	const ensureSpace = (needed) => {
		if (y - needed < margin) {
			if (pdfDoc.getPageCount() >= maxPages) {
				throw new ConversionError(`Converted Markdown document exceeds the ${maxPages}-page limit.`, {
					statusCode: 400,
					errorCode: 'CONVERSION_LIMIT_EXCEEDED',
				});
			}
			page = pdfDoc.addPage([width, height]);
			y = height - margin;
		}
	};

	const stripInlineFormatting = (s) => s
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/__([^_]+)__/g, '$1')
		.replace(/`([^`]+)`/g, '$1');

	const lines = text.split('\n');
	let inCodeBlock = false;

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (trimmed.startsWith('```')) {
			inCodeBlock = !inCodeBlock;
			y -= 4;
			continue;
		}
		if (inCodeBlock) {
			const wrapped = wrapLineToWidth(rawLine, fontMono, 9, maxWidth - 16);
			for (const wl of wrapped) {
				ensureSpace(13);
				page.drawRectangle({ x: margin, y: y - 12, width: maxWidth, height: 13, color: rgb(0.95, 0.96, 0.97) });
				if (wl) {
					page.drawText(wl, { x: margin + 8, y: y - 9.5, size: 9, font: fontMono, color: rgb(0.14, 0.16, 0.2) });
				}
				y -= 13;
			}
			continue;
		}
		if (!trimmed) {
			y -= 8;
			continue;
		}
		if (/^([-*_]){3,}$/.test(trimmed)) {
			ensureSpace(14);
			y -= 6;
			page.drawLine({
				start: { x: margin, y },
				end: { x: width - margin, y },
				thickness: 0.75,
				color: rgb(0.75, 0.78, 0.82),
			});
			y -= 8;
			continue;
		}

		const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
		if (headingMatch) {
			const level = headingMatch[1].length;
			const size = level === 1 ? 17 : (level === 2 ? 13.5 : 11.5);
			const lh = size + 6;
			const cleanHeading = stripInlineFormatting(headingMatch[2]);
			const wrapped = wrapLineToWidth(cleanHeading, fontBold, size, maxWidth);
			y -= level === 1 ? 6 : 4;
			for (const wl of wrapped) {
				ensureSpace(lh);
				page.drawText(wl, { x: margin, y: y - size, size, font: fontBold, color: rgb(0.06, 0.09, 0.14) });
				y -= lh;
			}
			y -= 3;
			continue;
		}

		const bulletMatch = trimmed.match(/^([-*+]|\d+\.)\s+(.+)$/);
		if (bulletMatch) {
			const marker = /^\d+\.$/.test(bulletMatch[1]) ? bulletMatch[1] : '*';
			const body = stripInlineFormatting(bulletMatch[2]);
			const isBoldLead = /^\*\*[^*]+\*\*/.test(bulletMatch[2]);
			const f = isBoldLead && !bulletMatch[2].replace(/^\*\*[^*]+\*\*/, '').trim() ? fontBold : fontRegular;
			const wrapped = wrapLineToWidth(body, f, 10.5, maxWidth - 18);
			for (let idx = 0; idx < wrapped.length; idx += 1) {
				ensureSpace(15);
				if (idx === 0) {
					page.drawText(marker, { x: margin + 4, y: y - 10.5, size: 10.5, font: fontBold, color: rgb(0.15, 0.18, 0.24) });
				}
				page.drawText(wrapped[idx], { x: margin + 18, y: y - 10.5, size: 10.5, font: f, color: rgb(0.1, 0.12, 0.15) });
				y -= 15;
			}
			continue;
		}

		const isEntirelyBold = /^\*\*[^*]+\*\*$/.test(trimmed);
		const bodyFont = isEntirelyBold ? fontBold : fontRegular;
		const cleanText = stripInlineFormatting(trimmed);
		const wrapped = wrapLineToWidth(cleanText, bodyFont, 10.5, maxWidth);
		for (const wl of wrapped) {
			ensureSpace(15);
			page.drawText(wl, { x: margin, y: y - 10.5, size: 10.5, font: bodyFont, color: rgb(0.1, 0.12, 0.15) });
			y -= 15;
		}
	}

	const pdfBuffer = Buffer.from(await pdfDoc.save());
	return { pdfBuffer, numPages: pdfDoc.getPageCount() };
}

// 4. Multi-page TIFF (.tif, .tiff) -> PDF (via sharp + pdf-lib)
async function convertTiffToPdf(buffer, opts = {}) {
	if (!hasTiffMagicBytes(buffer)) {
		throw new ConversionError('Invalid TIFF file header. Please upload a valid TIFF image.', {
			statusCode: 400,
			errorCode: 'INVALID_FILE_HEADER',
		});
	}
	const maxPages = opts.maxPages || MAX_CONVERTED_PAGES;
	sharp.concurrency(1);

	let meta;
	try {
		meta = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
	} catch (_) {
		throw new ConversionError('Unable to decode TIFF image. Please verify the file or export as PDF/PNG.', {
			statusCode: 400,
			errorCode: 'CONVERSION_FAILED',
		});
	}

	const pageCount = Math.max(1, Number(meta.pages) || 1);
	if (pageCount > maxPages) {
		throw new ConversionError(`Multi-page TIFF exceeds the ${maxPages}-page limit.`, {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}

	const pdfDoc = await PDFDocument.create();
	const paperBase = PAPER_SIZES_PT[String(opts.paperSize || 'letter').toLowerCase()] || PAPER_SIZES_PT.letter;
	const marginPt = 16;

	for (let p = 0; p < pageCount; p += 1) {
		const { data: pngBuffer, info } = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS, page: p })
			.rotate()
			.png()
			.toBuffer({ resolveWithObject: true });
		const imgW = info.width || paperBase.width;
		const imgH = info.height || paperBase.height;
		const isLandscape = imgW > imgH;
		const pageW = isLandscape ? paperBase.height : paperBase.width;
		const pageH = isLandscape ? paperBase.width : paperBase.height;
		const scale = Math.min((pageW - marginPt * 2) / imgW, (pageH - marginPt * 2) / imgH);
		const scaledW = imgW * scale;
		const scaledH = imgH * scale;
		const page = pdfDoc.addPage([pageW, pageH]);
		const pngImg = await pdfDoc.embedPng(pngBuffer);
		page.drawImage(pngImg, {
			x: (pageW - scaledW) / 2,
			y: (pageH - scaledH) / 2,
			width: scaledW,
			height: scaledH,
		});
	}

	const pdfBuffer = Buffer.from(await pdfDoc.save());
	if (pdfBuffer.length > MAX_CONVERTED_PDF_BYTES) {
		throw new ConversionError('Converted TIFF exceeds the maximum output PDF size limit.', {
			statusCode: 400,
			errorCode: 'CONVERSION_LIMIT_EXCEEDED',
		});
	}
	return { pdfBuffer, numPages: pageCount };
}

// Serialized queue so strictly 1 LibreOffice process runs at a time (Pi 5 / Termux memory safety)
let loQueueTail = Promise.resolve();
function runSerializedLibreOffice(fn) {
	const next = loQueueTail.then(fn, fn);
	loQueueTail = next.catch(() => {});
	return next;
}

function validateOfficeSignature(buffer, ext) {
	if (LIBREOFFICE_ZIP_EXTS.has(ext)) {
		const z = validateZipContainer(buffer);
		if (!z.ok) {
			if (z.reason === 'ZIP_BOMB_SUSPECTED') {
				throw new ConversionError('Document archive failed safety bounds (excessive uncompressed size).', {
					statusCode: 400,
					errorCode: 'ZIP_BOMB_SUSPECTED',
				});
			}
			throw new ConversionError(`Invalid ${ext.toUpperCase().slice(1)} file container. Please upload a valid document.`, {
				statusCode: 400,
				errorCode: 'INVALID_FILE_HEADER',
			});
		}
		return;
	}
	if (LIBREOFFICE_OLE2_EXTS.has(ext)) {
		if (!hasOle2MagicBytes(buffer)) {
			throw new ConversionError(`Invalid ${ext.toUpperCase().slice(1)} file header. Please upload a valid Office document.`, {
				statusCode: 400,
				errorCode: 'INVALID_FILE_HEADER',
			});
		}
		return;
	}
	if (LIBREOFFICE_RTF_EXTS.has(ext)) {
		if (!hasRtfMagicBytes(buffer)) {
			throw new ConversionError('Invalid RTF file header. Please upload a valid Rich Text Format document.', {
				statusCode: 400,
				errorCode: 'INVALID_FILE_HEADER',
			});
		}
		return;
	}
	throw new ConversionError('Unsupported Office document extension.', {
		statusCode: 400,
		errorCode: 'INVALID_FILE_HEADER',
	});
}

function execFilePromise(bin, args, options) {
	return new Promise((resolve, reject) => {
		execFile(bin, args, options, (err, stdout, stderr) => {
			if (err) {
				err.stdout = stdout;
				err.stderr = stderr;
				return reject(err);
			}
			resolve({ stdout, stderr });
		});
	});
}

// 5. Sandboxed Headless LibreOffice (.docx/.doc/.xlsx/.xls/.pptx/.ppt/.odt/.ods/.odp/.rtf) -> PDF
async function convertOfficeToPdf(buffer, ext, opts = {}) {
	const normalizedExt = String(ext || '').toLowerCase();
	if (!LIBREOFFICE_EXTS.has(normalizedExt)) {
		throw new ConversionError('Unsupported Office document type.', {
			statusCode: 400,
			errorCode: 'INVALID_FILE_HEADER',
		});
	}

	validateOfficeSignature(buffer, normalizedExt);

	const maxPages = opts.maxPages || MAX_CONVERTED_PAGES;
	const maxPdfBytes = opts.maxPdfBytes || MAX_CONVERTED_PDF_BYTES;
	const timeoutMs = opts.timeoutMs || LIBREOFFICE_TIMEOUT_MS;
	const customBin = opts.libreOfficeBin !== undefined ? opts.libreOfficeBin : process.env.LIBREOFFICE_BIN;
	const candidates = customBin ? [customBin] : ['soffice', 'libreoffice'];

	return runSerializedLibreOffice(async () => {
		const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-lo-'));
		try {
			try { fs.chmodSync(workDir, 0o700); } catch (_) { /* ignore on non-POSIX */ }
			const profileDir = path.join(workDir, 'profile');
			const outDir = path.join(workDir, 'out');
			fs.mkdirSync(profileDir, { mode: 0o700 });
			fs.mkdirSync(outDir, { mode: 0o700 });

			// Strictly fixed zero-PII input name (prevents flag injection & filename leakage)
			const inputPath = path.join(workDir, `input${normalizedExt}`);
			const expectedPdfPath = path.join(outDir, 'input.pdf');
			fs.writeFileSync(inputPath, buffer, { mode: 0o600 });

			const args = [
				'--headless',
				'--norestore',
				'--nologo',
				'--nodefault',
				'--nolockcheck',
				'--nofirststartwizard',
				`-env:UserInstallation=file://${profileDir}`,
				'--convert-to',
				'pdf',
				'--outdir',
				outDir,
				inputPath,
			];

			const execOpts = {
				timeout: timeoutMs,
				killSignal: 'SIGKILL',
				maxBuffer: 2 * 1024 * 1024,
				cwd: workDir,
				env: {
					PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
					HOME: workDir,
					TMPDIR: workDir,
					LANG: 'C.UTF-8',
					SAL_USE_VCLPLUGIN: 'svp',
				},
			};

			let converted = false;
			let notFoundCount = 0;

			for (const bin of candidates) {
				try {
					await execFilePromise(bin, args, execOpts);
					converted = true;
					break;
				} catch (err) {
					if (err && err.code === 'ENOENT') {
						notFoundCount += 1;
						continue;
					}
					if (err && (err.killed || err.signal === 'SIGKILL' || err.code === 'ETIMEDOUT')) {
						throw new ConversionError('Document conversion timed out. Please export as PDF and re-upload.', {
							statusCode: 504,
							errorCode: 'CONVERSION_TIMEOUT',
						});
					}
					throw new ConversionError('Unable to convert this Office document. Please verify the file or export as PDF.', {
						statusCode: 400,
						errorCode: 'CONVERSION_FAILED',
					});
				}
			}

			if (!converted && notFoundCount === candidates.length) {
				throw new ConversionError('Office document conversion is not enabled on this kiosk host. Please export as PDF and re-upload.', {
					statusCode: 415,
					errorCode: 'CONVERTER_UNAVAILABLE',
				});
			}

			if (!fs.existsSync(expectedPdfPath)) {
				throw new ConversionError('Document conversion did not produce a printable PDF. Please export as PDF and re-upload.', {
					statusCode: 400,
					errorCode: 'CONVERSION_FAILED',
				});
			}

			const stat = fs.statSync(expectedPdfPath);
			if (stat.size > maxPdfBytes) {
				throw new ConversionError('Converted PDF exceeds the maximum allowed size. Please reduce file size or export as PDF.', {
					statusCode: 400,
					errorCode: 'CONVERSION_LIMIT_EXCEEDED',
				});
			}

			const pdfBuffer = fs.readFileSync(expectedPdfPath);
			if (!hasPdfMagicBytes(pdfBuffer)) {
				throw new ConversionError('Converted output was not a valid PDF document.', {
					statusCode: 400,
					errorCode: 'CONVERSION_FAILED',
				});
			}

			const pdfDoc = await PDFDocument.load(pdfBuffer);
			const numPages = pdfDoc.getPageCount();
			if (!Number.isInteger(numPages) || numPages < 1) {
				throw new ConversionError('Converted document contains no printable pages.', {
					statusCode: 400,
					errorCode: 'CONVERSION_FAILED',
				});
			}
			if (numPages > maxPages) {
				throw new ConversionError(`Converted document exceeds the ${maxPages}-page limit.`, {
					statusCode: 400,
					errorCode: 'CONVERSION_LIMIT_EXCEEDED',
				});
			}

			return { pdfBuffer, numPages };
		} finally {
			fs.rmSync(workDir, { recursive: true, force: true });
		}
	});
}

module.exports = {
	ConversionError,
	MAX_CONVERTED_PAGES,
	MAX_CONVERTED_PDF_BYTES,
	LIBREOFFICE_TIMEOUT_MS,
	MAX_CSV_ROWS,
	MAX_CSV_COLS,
	sanitizePdfText,
	parseDelimitedText,
	convertTextToPdf,
	convertDelimitedToPdf,
	convertMarkdownToPdf,
	convertTiffToPdf,
	convertOfficeToPdf,
};

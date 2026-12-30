'use strict';

const path = require('path');

// Upload validation & edge-file hygiene helpers.
// Owned by: inkdrop-hardware-eng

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

// helper: verify TIFF magic bytes (II*\0, MM\0*, BigTIFF II+\0, MM\0+)
function hasTiffMagicBytes(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
	const b0 = buffer[0], b1 = buffer[1], b2 = buffer[2], b3 = buffer[3];
	const le = b0 === 0x49 && b1 === 0x49 && (b2 === 0x2a || b2 === 0x2b) && b3 === 0x00;
	const be = b0 === 0x4d && b1 === 0x4d && b2 === 0x00 && (b3 === 0x2a || b3 === 0x2b);
	return le || be;
}

// helper: verify OLE2 Compound Binary File magic bytes (.doc, .xls, .ppt)
function hasOle2MagicBytes(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 8) return false;
	return buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0
		&& buffer[4] === 0xa1 && buffer[5] === 0xb1 && buffer[6] === 0x1a && buffer[7] === 0xe1;
}

// helper: verify RTF header ({\rtf with optional UTF-8 BOM / leading whitespace)
function hasRtfMagicBytes(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 5) return false;
	let offset = 0;
	if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
		offset = 3;
	}
	while (offset < Math.min(buffer.length, 32) && (buffer[offset] === 0x20 || buffer[offset] === 0x09 || buffer[offset] === 0x0a || buffer[offset] === 0x0d)) {
		offset += 1;
	}
	return buffer.subarray(offset, offset + 5).toString('ascii') === '{\\rtf';
}

// helper: validate ZIP container header + Central Directory + zip-bomb bounds (.docx/.xlsx/.pptx/.odt/.ods/.odp)
const MAX_ZIP_ENTRIES = 5000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MB uncompressed ceiling
const MAX_ZIP_RATIO = 100;

function validateZipContainer(buffer, opts = {}) {
	const maxEntries = opts.maxEntries || MAX_ZIP_ENTRIES;
	const maxUncompressedBytes = opts.maxUncompressedBytes || MAX_ZIP_UNCOMPRESSED_BYTES;
	const maxRatio = opts.maxRatio || MAX_ZIP_RATIO;

	if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
		return { ok: false, reason: 'INVALID_ZIP_HEADER' };
	}
	if (buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
		return { ok: false, reason: 'INVALID_ZIP_HEADER' };
	}

	// Scan backward for End of Central Directory (0x06054b50)
	const minOffset = Math.max(0, buffer.length - 65557);
	let eocdOffset = -1;
	for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
		if (buffer.readUInt32LE(i) === 0x06054b50) {
			eocdOffset = i;
			break;
		}
	}
	if (eocdOffset < 0) {
		return { ok: false, reason: 'CORRUPT_ZIP_ARCHIVE' };
	}

	const entryCount = buffer.readUInt16LE(eocdOffset + 10);
	const cdSize = buffer.readUInt32LE(eocdOffset + 12);
	const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

	if (entryCount === 0 || entryCount > maxEntries) {
		return { ok: false, reason: entryCount > maxEntries ? 'ZIP_BOMB_SUSPECTED' : 'CORRUPT_ZIP_ARCHIVE' };
	}
	if (cdOffset + cdSize > eocdOffset) {
		return { ok: false, reason: 'CORRUPT_ZIP_ARCHIVE' };
	}

	let pos = cdOffset;
	let totalUncompressed = 0;
	for (let idx = 0; idx < entryCount; idx += 1) {
		if (pos + 46 > cdOffset + cdSize || buffer.readUInt32LE(pos) !== 0x02014b50) {
			return { ok: false, reason: 'CORRUPT_ZIP_ARCHIVE' };
		}
		const compressedSize = buffer.readUInt32LE(pos + 20);
		const uncompressedSize = buffer.readUInt32LE(pos + 24);
		const nameLen = buffer.readUInt16LE(pos + 28);
		const extraLen = buffer.readUInt16LE(pos + 30);
		const commentLen = buffer.readUInt16LE(pos + 32);

		totalUncompressed += uncompressedSize;
		if (totalUncompressed > maxUncompressedBytes) {
			return { ok: false, reason: 'ZIP_BOMB_SUSPECTED' };
		}
		if (uncompressedSize > 1_000_000 && compressedSize > 0 && (uncompressedSize / compressedSize) > maxRatio) {
			return { ok: false, reason: 'ZIP_BOMB_SUSPECTED' };
		}
		pos += 46 + nameLen + extraLen + commentLen;
	}

	return { ok: true, entryCount, totalUncompressed };
}

function hasZipMagicBytes(buffer) {
	return validateZipContainer(buffer).ok;
}

// helper: verify valid UTF-8 plain text (rejects NULs, binary executables, archives, and non-UTF8)
const BINARY_SIGNATURES = [
	Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
	Buffer.from([0x4d, 0x5a, 0x90, 0x00]), // PE/MZ executable
	Buffer.from([0xfe, 0xed, 0xfa, 0xce]), // Mach-O 32
	Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), // Mach-O 64
	Buffer.from([0xce, 0xfa, 0xed, 0xfe]), // Mach-O 32 LE
	Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), // Mach-O 64 LE
	Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Java class / Mach-O fat
	Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP
	Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), // OLE2
	Buffer.from([0x25, 0x50, 0x44, 0x46]), // %PDF
];

function isValidUtf8Text(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
	for (const sig of BINARY_SIGNATURES) {
		if (buffer.length >= sig.length && buffer.subarray(0, sig.length).equals(sig)) {
			return false;
		}
	}
	// Reject NUL bytes and excessive non-printable control characters
	let controlCount = 0;
	const sampleLen = Math.min(buffer.length, 65536);
	for (let i = 0; i < sampleLen; i += 1) {
		const b = buffer[i];
		if (b === 0x00) return false;
		if (b < 0x09 || (b > 0x0d && b < 0x20)) {
			controlCount += 1;
		}
	}
	if (controlCount / sampleLen > 0.02) return false;

	try {
		const decoder = new TextDecoder('utf-8', { fatal: true });
		const text = decoder.decode(buffer);
		return text.trim().length > 0;
	} catch (_) {
		return false;
	}
}

const TEXT_DOC_EXTS = new Set(['.txt', '.csv', '.tsv', '.md']);
const TIFF_EXTS = new Set(['.tif', '.tiff']);
const LIBREOFFICE_ZIP_EXTS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp']);
const LIBREOFFICE_OLE2_EXTS = new Set(['.doc', '.xls', '.ppt']);
const LIBREOFFICE_RTF_EXTS = new Set(['.rtf']);
const LIBREOFFICE_EXTS = new Set([...LIBREOFFICE_ZIP_EXTS, ...LIBREOFFICE_OLE2_EXTS, ...LIBREOFFICE_RTF_EXTS]);
const UNSUPPORTED_OFFICE_EXTS = new Set(['.pages', '.numbers', '.key']);
const OFFICE_DOC_EXTS = new Set([...LIBREOFFICE_EXTS, ...UNSUPPORTED_OFFICE_EXTS]);

const RASTER_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.heic', '.heif', '.tif', '.tiff']);

// Helper: check if file is an image
function isImageFile(mimetype) {
	return [
		'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/bmp', 'image/webp',
		'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence',
		'image/tiff', 'image/tif',
	].includes(mimetype);
}

function isTiffMimeOrExt(mimetype, ext) {
	return ['image/tiff', 'image/tif'].includes(mimetype) || TIFF_EXTS.has(ext);
}

module.exports = {
	sanitizeOriginalName,
	hasPdfMagicBytes,
	HEIF_BRANDS,
	hasHeifMagicBytes,
	isHeifMimeOrExt,
	hasTiffMagicBytes,
	isTiffMimeOrExt,
	hasOle2MagicBytes,
	hasRtfMagicBytes,
	validateZipContainer,
	hasZipMagicBytes,
	isValidUtf8Text,
	TEXT_DOC_EXTS,
	TIFF_EXTS,
	LIBREOFFICE_ZIP_EXTS,
	LIBREOFFICE_OLE2_EXTS,
	LIBREOFFICE_RTF_EXTS,
	LIBREOFFICE_EXTS,
	UNSUPPORTED_OFFICE_EXTS,
	OFFICE_DOC_EXTS,
	RASTER_IMAGE_EXTS,
	isImageFile,
};

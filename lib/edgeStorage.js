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

const OFFICE_DOC_EXTS = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.pages', '.odt', '.rtf']);

// Helper: check if file is an image
function isImageFile(mimetype) {
	return ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/bmp', 'image/webp', 'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence'].includes(mimetype);
}

module.exports = {
	sanitizeOriginalName,
	hasPdfMagicBytes,
	HEIF_BRANDS,
	hasHeifMagicBytes,
	isHeifMimeOrExt,
	OFFICE_DOC_EXTS,
	isImageFile,
};

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');

const {
	hasPdfMagicBytes,
	hasTiffMagicBytes,
	hasOle2MagicBytes,
	hasRtfMagicBytes,
	validateZipContainer,
	isValidUtf8Text,
} = require('../lib/edgeStorage');
const {
	ConversionError,
	convertTextToPdf,
	convertDelimitedToPdf,
	convertMarkdownToPdf,
	convertTiffToPdf,
	convertOfficeToPdf,
} = require('../lib/converters');

function hasLibreOffice() {
	for (const bin of ['soffice', 'libreoffice']) {
		try {
			execFileSync(bin, ['--version'], { stdio: 'ignore', timeout: 5000 });
			return bin;
		} catch (_) { /* try next */ }
	}
	return null;
}

// Build a minimal synthetic ZIP whose Central Directory claims huge uncompressedSize (zip-bomb test)
function buildSyntheticZipBombBuffer(claimedUncompressedBytes = 200 * 1024 * 1024) {
	const name = Buffer.from('bomb.xml', 'ascii');
	const lfh = Buffer.alloc(30 + name.length);
	lfh.writeUInt32LE(0x04034b50, 0);
	lfh.writeUInt16LE(20, 4);
	lfh.writeUInt32LE(10, 18); // compressed
	lfh.writeUInt32LE(claimedUncompressedBytes, 22);
	lfh.writeUInt16LE(name.length, 26);
	name.copy(lfh, 30);

	const data = Buffer.alloc(10, 0x41);
	const cdOffset = lfh.length + data.length;

	const cd = Buffer.alloc(46 + name.length);
	cd.writeUInt32LE(0x02014b50, 0);
	cd.writeUInt16LE(20, 4);
	cd.writeUInt16LE(20, 6);
	cd.writeUInt32LE(10, 20); // compressedSize
	cd.writeUInt32LE(claimedUncompressedBytes, 24); // uncompressedSize
	cd.writeUInt16LE(name.length, 28);
	name.copy(cd, 46);

	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(cd.length, 12);
	eocd.writeUInt32LE(cdOffset, 16);

	return Buffer.concat([lfh, data, cd, eocd]);
}

describe('Multi-format converters — pure Node (TXT, CSV, TSV, MD) & TIFF', () => {
	it('converts .txt with UTF-8 smart punctuation and wraps long lines cleanly', async () => {
		const sample = Buffer.from(
			'InkDrop Receipt — Yellowknife\n\u201CHello\u201D \u2014 Testing…\n' + 'A'.repeat(180) + '\nSecond paragraph.\n',
			'utf8'
		);
		const { pdfBuffer, numPages } = await convertTextToPdf(sample);
		assert.equal(hasPdfMagicBytes(pdfBuffer), true);
		assert.equal(numPages, 1);
		const doc = await PDFDocument.load(pdfBuffer);
		assert.equal(doc.getPageCount(), 1);
	});

	it('enforces maxPages cap on oversized .txt documents', async () => {
		const huge = Buffer.from(Array.from({ length: 200 }, (_, i) => `Line ${i + 1}: sample text`).join('\n'), 'utf8');
		await assert.rejects(
			() => convertTextToPdf(huge, { maxPages: 2 }),
			(err) => err instanceof ConversionError && err.errorCode === 'CONVERSION_LIMIT_EXCEEDED' && err.statusCode === 400
		);
	});

	it('converts .csv and .tsv into clean tabular PDFs with auto-landscape for wide tables', async () => {
		const csv = Buffer.from('Name,Role,City\n"Alice, A.",Engineer,"Yellowknife, NT"\nBob,Ops,Calgary\n', 'utf8');
		const csvOut = await convertDelimitedToPdf(csv, { delimiter: ',' });
		assert.equal(hasPdfMagicBytes(csvOut.pdfBuffer), true);
		assert.equal(csvOut.numPages, 1);
		const csvDoc = await PDFDocument.load(csvOut.pdfBuffer);
		const { width: pW, height: pH } = csvDoc.getPages()[0].getSize();
		assert.ok(pH > pW, 'narrow CSV should render in portrait');

		const wideTsv = Buffer.from('C1\tC2\tC3\tC4\tC5\tC6\tC7\n1\t2\t3\t4\t5\t6\t7\n', 'utf8');
		const tsvOut = await convertDelimitedToPdf(wideTsv, { delimiter: '\t' });
		assert.equal(hasPdfMagicBytes(tsvOut.pdfBuffer), true);
		const tsvDoc = await PDFDocument.load(tsvOut.pdfBuffer);
		const { width: lW, height: lH } = tsvDoc.getPages()[0].getSize();
		assert.ok(lW > lH, 'wide TSV (>=6 cols) should auto-select landscape');
	});

	it('converts .md with headings, bullets, bold, horizontal rules, and code blocks', async () => {
		const md = Buffer.from([
			'# InkDrop Kiosk Guide',
			'## Supported Formats',
			'- **PDF** and raster images',
			'- Plain text, CSV, TSV, and Markdown',
			'---',
			'```',
			'GET /health -> 200 OK',
			'```',
			'Normal paragraph with [link](https://example.com) and `inline code`.',
		].join('\n'), 'utf8');
		const { pdfBuffer, numPages } = await convertMarkdownToPdf(md);
		assert.equal(hasPdfMagicBytes(pdfBuffer), true);
		assert.equal(numPages, 1);
	});

	it('converts .tif / .tiff raster images via sharp and rejects spoofed TIFF headers', async () => {
		const tiffBuf = await sharp({
			create: { width: 200, height: 120, channels: 3, background: { r: 20, g: 120, b: 220 } },
		}).tiff().toBuffer();

		assert.equal(hasTiffMagicBytes(tiffBuf), true);
		const { pdfBuffer, numPages } = await convertTiffToPdf(tiffBuf);
		assert.equal(hasPdfMagicBytes(pdfBuffer), true);
		assert.equal(numPages, 1);

		await assert.rejects(
			() => convertTiffToPdf(Buffer.from('not-a-tiff')),
			(err) => err instanceof ConversionError && err.errorCode === 'INVALID_FILE_HEADER'
		);
	});
});

describe('Security validation — disguised executables, corrupt files, zip-bombs & fallback', () => {
	it('rejects disguised ELF and PE/MZ executables across text and Office validators', async () => {
		const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00]);
		const pe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

		assert.equal(isValidUtf8Text(elf), false);
		assert.equal(isValidUtf8Text(pe), false);
		assert.equal(hasOle2MagicBytes(elf), false);
		assert.equal(hasRtfMagicBytes(pe), false);

		await assert.rejects(() => convertTextToPdf(elf), (e) => e.errorCode === 'INVALID_FILE_HEADER');
		await assert.rejects(() => convertMarkdownToPdf(pe), (e) => e.errorCode === 'INVALID_FILE_HEADER');
		await assert.rejects(() => convertOfficeToPdf(elf, '.docx'), (e) => e.errorCode === 'INVALID_FILE_HEADER');
		await assert.rejects(() => convertOfficeToPdf(pe, '.doc'), (e) => e.errorCode === 'INVALID_FILE_HEADER');
		await assert.rejects(() => convertOfficeToPdf(pe, '.rtf'), (e) => e.errorCode === 'INVALID_FILE_HEADER');
	});

	it('rejects corrupt ZIP archives and zip-bomb containers', async () => {
		assert.equal(validateZipContainer(Buffer.from('PK\x03\x04dummy')).ok, false);

		const bomb = buildSyntheticZipBombBuffer(200 * 1024 * 1024);
		const check = validateZipContainer(bomb);
		assert.equal(check.ok, false);
		assert.equal(check.reason, 'ZIP_BOMB_SUSPECTED');

		await assert.rejects(
			() => convertOfficeToPdf(bomb, '.docx'),
			(e) => e instanceof ConversionError && e.errorCode === 'ZIP_BOMB_SUSPECTED' && e.statusCode === 400
		);
	});

	it('returns 415 CONVERTER_UNAVAILABLE cleanly without temp-dir leaks when LibreOffice is absent', async () => {
		const rtf = Buffer.from('{\\rtf1\\ansi Hello InkDrop}', 'ascii');
		const beforeDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('inkdrop-lo-'));

		await assert.rejects(
			() => convertOfficeToPdf(rtf, '.rtf', { libreOfficeBin: '/nonexistent/soffice-missing' }),
			(e) => e instanceof ConversionError
				&& e.statusCode === 415
				&& e.errorCode === 'CONVERTER_UNAVAILABLE'
				&& !e.message.includes('inkdrop-lo-')
		);

		const afterDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('inkdrop-lo-'));
		assert.deepEqual(afterDirs, beforeDirs, 'temp dir must be cleaned up on unavailable binary');
	});
});

describe('Sandboxed headless LibreOffice — all 10 Office/ODF/RTF formats & HTTP /upload integration', () => {
	const loBin = hasLibreOffice();
	let fixtureDir;
	let fixtures = {};
	let server;
	let baseUrl;

	before(async () => {
		if (loBin) {
			fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-fixtures-'));
			const prof = path.join(fixtureDir, 'prof');
			fs.mkdirSync(prof);

			// Generate real minimal fixtures across all 10 Office/ODF/RTF formats via LibreOffice
			const rtfPath = path.join(fixtureDir, 'sample.rtf');
			fs.writeFileSync(rtfPath, '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Helvetica;}}\\f0\\fs24 InkDrop Office Conversion Test.}', 'ascii');
			fixtures['.rtf'] = fs.readFileSync(rtfPath);

			const csvPath = path.join(fixtureDir, 'sheet.csv');
			fs.writeFileSync(csvPath, 'Item,Qty,Price\nLetter BW,2,1.09\nColor,1,1.29\n', 'utf8');

			const gen = (srcPath, targetFmt) => {
				execFileSync(loBin, [
					'--headless', '--norestore', '--nologo', '--nodefault', '--nolockcheck',
					`-env:UserInstallation=file://${prof}`,
					'--convert-to', targetFmt,
					'--outdir', fixtureDir,
					srcPath,
				], { timeout: 30000, stdio: 'ignore' });
				const stem = path.basename(srcPath, path.extname(srcPath));
				return fs.readFileSync(path.join(fixtureDir, `${stem}.${targetFmt}`));
			};

			// Word / Writer formats
			fixtures['.docx'] = gen(rtfPath, 'docx');
			fixtures['.doc'] = gen(rtfPath, 'doc');
			fixtures['.odt'] = gen(rtfPath, 'odt');

			// Excel / Calc formats
			fixtures['.xlsx'] = gen(csvPath, 'xlsx');
			fixtures['.xls'] = gen(csvPath, 'xls');
			fixtures['.ods'] = gen(csvPath, 'ods');

			// Presentation formats (create a minimal valid ODP ZIP then convert to pptx & ppt)
			const odpPath = path.join(fixtureDir, 'deck.odp');
			const pyMakeOdp = `
import zipfile
with zipfile.ZipFile(${JSON.stringify(odpPath)}, 'w') as z:
    z.writestr('mimetype', 'application/vnd.oasis.opendocument.presentation', compress_type=zipfile.ZIP_STORED)
    z.writestr('META-INF/manifest.xml', '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>')
    z.writestr('content.xml', '<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:presentation><draw:page draw:name="Slide1"><draw:frame><draw:text-box><text:p>InkDrop Slide</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>')
`;
			execFileSync('python3', ['-c', pyMakeOdp], { timeout: 10000 });
			fixtures['.odp'] = fs.readFileSync(odpPath);
			fixtures['.pptx'] = gen(odpPath, 'pptx');
			fixtures['.ppt'] = gen(odpPath, 'ppt');
		}

		process.env.MOCK_PAYMENTS = 'true';
		process.env.PRINTER_MODE = 'simulate';
		const { app } = require('../server');
		await new Promise((resolve) => {
			server = app.listen(0, '127.0.0.1', () => {
				baseUrl = `http://127.0.0.1:${server.address().port}`;
				resolve();
			});
		});
	});

	after(async () => {
		if (server) await new Promise((resolve) => server.close(resolve));
		if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
	});

	it('converts all 10 Office/ODF/RTF formats via sandboxed LibreOffice and cleans up temp dirs', async (t) => {
		if (!loBin) {
			t.skip('LibreOffice binary not installed on host');
			return;
		}
		const beforeDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('inkdrop-lo-'));

		for (const ext of ['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.odt', '.ods', '.odp', '.rtf']) {
			const buf = fixtures[ext];
			assert.ok(buf && buf.length > 0, `fixture missing for ${ext}`);
			const { pdfBuffer, numPages } = await convertOfficeToPdf(buf, ext);
			assert.equal(hasPdfMagicBytes(pdfBuffer), true, `${ext} did not produce valid PDF`);
			assert.ok(numPages >= 1, `${ext} produced 0 pages`);
		}

		const afterDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('inkdrop-lo-'));
		assert.deepEqual(afterDirs, beforeDirs, 'no leftover inkdrop-lo-* temp directories');
	});

	it('accepts TXT, CSV, TSV, MD, TIFF, and DOCX via POST /upload + POST /job/:code/replace and rejects .pages', async () => {
		const tiffBuf = await sharp({
			create: { width: 100, height: 100, channels: 3, background: { r: 240, g: 240, b: 240 } },
		}).tiff().toBuffer();

		const uploads = [
			{ name: 'notes.txt', mime: 'text/plain', buf: Buffer.from('Hello InkDrop!\nLine 2.\n') },
			{ name: 'data.csv', mime: 'text/csv', buf: Buffer.from('ColA,ColB\n1,2\n') },
			{ name: 'table.tsv', mime: 'text/tab-separated-values', buf: Buffer.from('K\tV\nA\tB\n') },
			{ name: 'readme.md', mime: 'text/markdown', buf: Buffer.from('# Title\n- Bullet 1\n') },
			{ name: 'scan.tiff', mime: 'image/tiff', buf: tiffBuf },
		];
		if (loBin && fixtures['.docx']) {
			uploads.push({
				name: 'proposal.docx',
				mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
				buf: fixtures['.docx'],
			});
		}

		for (const item of uploads) {
			const fd = new FormData();
			fd.append('file', new Blob([item.buf], { type: item.mime }), item.name);
			const res = await fetch(`${baseUrl}/upload`, { method: 'POST', body: fd });
			assert.equal(res.status, 200, `${item.name} upload failed with ${res.status}`);
			const body = await res.json();
			assert.match(body.printCode, /^\d{6}$/);
			assert.ok(body.numPages >= 1);

			// Test replace with Markdown on the first job
			if (item.name === 'notes.txt') {
				const rfd = new FormData();
				rfd.append('file', new Blob([Buffer.from('# Replaced\nUpdated text.')], { type: 'text/markdown' }), 'updated.md');
				const repRes = await fetch(`${baseUrl}/job/${body.printCode}/replace`, {
					method: 'POST',
					headers: { 'X-Preview-Token': body.previewToken },
					body: rfd,
				});
				assert.equal(repRes.status, 200);
				const repBody = await repRes.json();
				assert.equal(repBody.originalName, 'updated.md');
			}

			// Clean up job immediately
			const delRes = await fetch(`${baseUrl}/job/${body.printCode}`, {
				method: 'DELETE',
				headers: { 'X-Preview-Token': body.previewToken },
			});
			assert.equal(delRes.status, 200);
		}

		// Apple iWork .pages still returns clear 400 guidance
		const pagesFd = new FormData();
		pagesFd.append('file', new Blob([Buffer.from('dummy')], { type: 'application/octet-stream' }), 'brochure.pages');
		const pagesRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: pagesFd });
		assert.equal(pagesRes.status, 400);
		const pagesBody = await pagesRes.json();
		assert.equal(pagesBody.errorCode, 'UNSUPPORTED_OFFICE_FORMAT');
		assert.match(pagesBody.error, /PDF/i);
	});
});

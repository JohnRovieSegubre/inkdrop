const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-test-'));
process.env.NODE_ENV = 'test';
process.env.MOCK_PAYMENTS = 'true';
process.env.INKDROP_UPLOADS_DIR = path.join(tmpRoot, 'secure_prints');
process.env.INKDROP_CODES_FILE = path.join(tmpRoot, 'print_codes.json');
process.env.LOOKUP_RATE_LIMIT = '100';

const { app, calculateAmountCents, sanitizeOriginalName } = require('../server');

let server;
let baseUrl;

before(async () => {
	await new Promise((resolve) => {
		server = app.listen(0, '127.0.0.1', () => {
			const addr = server.address();
			baseUrl = `http://127.0.0.1:${addr.port}`;
			resolve();
		});
	});
});

after(async () => {
	await new Promise((resolve) => server.close(resolve));
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('InkDrop pricing & helpers', () => {
	it('ignores duplex discount on 1-page documents and enforces $0.50 minimum', () => {
		const res = calculateAmountCents({
			numPages: 1,
			copies: 1,
			isColor: false,
			paperSize: 'letter',
			isDuplex: true,
		});
		assert.equal(res.effectiveDuplex, false);
		assert.equal(res.finalAmountInCents, 50);
	});

	it('applies duplex discount on multi-page documents', () => {
		const res = calculateAmountCents({
			numPages: 2,
			copies: 3,
			isColor: true,
			paperSize: 'legal',
			isDuplex: true,
		});
		assert.equal(res.effectiveDuplex, true);
		// 2 * 50 * 1.25 * 0.95 * 3 = 356.25 -> 356 cents
		assert.equal(res.finalAmountInCents, 356);
	});

	it('sanitizes uploaded filenames safely', () => {
		assert.equal(sanitizeOriginalName('../../evil\r\nname.pdf', 'fallback.pdf'), 'evilname.pdf');
	});
});

describe('InkDrop HTTP endpoints', () => {
	it('serves /config with mockPayments=true and maxUploadMb', async () => {
		const r = await fetch(`${baseUrl}/config`);
		assert.equal(r.status, 200);
		const j = await r.json();
		assert.equal(j.mockPayments, true);
		assert.equal(j.maxUploadMb, 25);
	});

	it('handles PDF upload without priceQuote, validates copies, and completes mock pay + print', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		const pdfBytes = await doc.save();

		const form = new FormData();
		form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'resume-final.pdf');

		const up = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(up.status, 200);
		const upJson = await up.json();
		assert.match(upJson.printCode, /^\d{6}$/);
		assert.equal(upJson.numPages, 2);
		assert.equal(upJson.originalName, 'resume-final.pdf');
		assert.equal('priceQuote' in upJson, false);

		// Lookup shows originalName
		const details = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode }),
		});
		assert.equal(details.status, 200);
		const dJson = await details.json();
		assert.equal(dJson.originalName, 'resume-final.pdf');
		assert.equal(dJson.numPages, 2);

		// Invalid copies rejected
		const badCopies = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode, copies: -3 }),
		});
		assert.equal(badCopies.status, 400);

		// Valid mock payment
		const pi = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				printCode: upJson.printCode,
				copies: 3,
				isColor: true,
				paperSize: 'legal',
				isDuplex: true,
			}),
		});
		assert.equal(pi.status, 200);
		const piJson = await pi.json();
		assert.equal(piJson.mock, true);
		assert.equal(piJson.finalAmount, 356);

		// Print + secure delete
		const pr = await fetch(`${baseUrl}/print`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode }),
		});
		assert.equal(pr.status, 200);
		const prJson = await pr.json();
		assert.equal(prJson.success, true);
		assert.equal(prJson.printOptions.copies, 3);
		assert.equal(prJson.printOptions.duplex, 'DuplexNoTumble');

		// Job should be deleted after print
		const afterPrint = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode }),
		});
		assert.equal(afterPrint.status, 404);
	});

	it('accepts PNG image upload and converts it to a 1-page PDF', async () => {
		const pngBuf = await sharp({
			create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 107, b: 0 } },
		}).png().toBuffer();

		const form = new FormData();
		form.append('file', new Blob([pngBuf], { type: 'image/png' }), 'photo.png');

		const up = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(up.status, 200);
		const upJson = await up.json();
		assert.equal(upJson.numPages, 1);
		assert.equal(upJson.isImage, true);
		assert.equal(upJson.originalName, 'photo.png');
	});

	it('treats string "false" booleans as false and rejects concurrent duplicate /print calls', async () => {
		const pdfDoc = await PDFDocument.create();
		pdfDoc.addPage([612, 792]);
		pdfDoc.addPage([612, 792]);
		const pdfBytes = await pdfDoc.save();

		const form = new FormData();
		form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'race-check.pdf');
		const up = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(up.status, 200);
		const upJson = await up.json();

		const pi = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				printCode: upJson.printCode,
				copies: 1,
				isColor: 'false',
				isDuplex: 'false',
				paperSize: 'letter',
			}),
		});
		assert.equal(pi.status, 200);

		const [pr1, pr2] = await Promise.all([
			fetch(`${baseUrl}/print`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ printCode: upJson.printCode }),
			}),
			fetch(`${baseUrl}/print`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ printCode: upJson.printCode }),
			}),
		]);

		const statuses = [pr1.status, pr2.status].sort((a, b) => a - b);
		assert.deepEqual(statuses, [200, 409]);

		const okRes = pr1.status === 200 ? pr1 : pr2;
		const okJson = await okRes.json();
		assert.equal(okJson.printOptions.color, 'monochrome');
		assert.equal(okJson.printOptions.duplex, 'None');
	});

	it('serves /health and rejects malformed JSON cleanly', async () => {
		const h = await fetch(`${baseUrl}/health`);
		assert.equal(h.status, 200);
		const hj = await h.json();
		assert.equal(hj.ok, true);

		const bad = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{not-valid-json',
		});
		assert.equal(bad.status, 400);
		const bj = await bad.json();
		assert.match(bj.error, /Invalid JSON/i);
	});

	it('rejects empty uploads and accepts octet-stream PDF by extension', async () => {
		const emptyForm = new FormData();
		emptyForm.append('file', new Blob([], { type: 'application/pdf' }), 'empty.pdf');
		const emptyRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: emptyForm });
		assert.equal(emptyRes.status, 400);

		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		const bytes = await doc.save();
		const octForm = new FormData();
		octForm.append('file', new Blob([bytes], { type: 'application/octet-stream' }), 'scan.pdf');
		const octRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: octForm });
		assert.equal(octRes.status, 200);
		const oj = await octRes.json();
		assert.equal(oj.numPages, 1);
	});
});

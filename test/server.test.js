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

describe('Printer adapter (IPP & PJL) and zero-CDN frontend', () => {
	const http = require('node:http');
	const {
		IPP_OP_GET_PRINTER_ATTRIBUTES,
		IPP_OP_PRINT_JOB,
		TAG_ENUM,
		TAG_BOOLEAN,
		TAG_KEYWORD,
		TAG_INTEGER,
		encodeAttr,
		buildIppRequest,
		parseIppResponse,
		buildPjlJob,
		checkPrinterReady,
		sendPrintJob,
	} = require('../printer');

	it('builds PJL wrapper with copies, paper size, duplex binding, render mode, and PDF bytes', () => {
		const fakePdf = Buffer.from('%PDF-1.4\n%%EOF');
		const payload = buildPjlJob(fakePdf, {
			copies: 3,
			paperSize: 'Legal',
			duplex: 'DuplexNoTumble',
			color: 'color',
		}).toString('ascii');

		assert.match(payload, /@PJL SET COPIES=3\r\n/);
		assert.match(payload, /@PJL SET PAPER=LEGAL\r\n/);
		assert.match(payload, /@PJL SET DUPLEX=ON\r\n/);
		assert.match(payload, /@PJL SET BINDING=LONGEDGE\r\n/);
		assert.match(payload, /@PJL SET RENDERMODE=COLOR\r\n/);
		assert.match(payload, /@PJL ENTER LANGUAGE=PDF\r\n%PDF-1\.4/);
		assert.match(payload, /@PJL EOJ NAME="InkDrop"/);
	});

	it('sends IPP Get-Printer-Attributes and Print-Job to a local mock IPP server', async () => {
		const received = [];
		const mockIpp = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => {
				const buf = Buffer.concat(chunks);
				const opId = buf.readUInt16BE(2);
				received.push({ opId, contentType: req.headers['content-type'], length: buf.length, body: buf });

				if (opId === IPP_OP_GET_PRINTER_ATTRIBUTES) {
					const reply = Buffer.concat([
						Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
						Buffer.from([0x01]),
						Buffer.from([0x04]),
						encodeAttr(TAG_ENUM, 'printer-state', 3),
						encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
						encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'none'),
						Buffer.from([0x03]),
					]);
					res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
					return res.end(reply);
				}

				if (opId === IPP_OP_PRINT_JOB) {
					const reply = Buffer.concat([
						Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
						Buffer.from([0x01]),
						Buffer.from([0x02]),
						encodeAttr(TAG_INTEGER, 'job-id', 42),
						Buffer.from([0x03]),
					]);
					res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
					return res.end(reply);
				}

				res.writeHead(400);
				res.end();
			});
		});

		await new Promise((resolve) => mockIpp.listen(0, '127.0.0.1', resolve));
		try {
			const port = mockIpp.address().port;
			const cfg = { mode: 'ipp', ip: '127.0.0.1', port, uri: `ipp://127.0.0.1:${port}/ipp/print`, allowInsecureTls: false };

			const health = await checkPrinterReady(cfg);
			assert.equal(health.ready, true);
			assert.equal(health.state, 3);

			const pdf = Buffer.from('%PDF-1.4\n%%EOF');
			const out = await sendPrintJob(pdf, {
				jobName: 'resume.pdf',
				printOptions: { copies: 2, paperSize: 'Legal', duplex: 'DuplexNoTumble', color: 'color' },
			}, cfg);
			assert.equal(out.protocol, 'ipp');
			assert.equal(out.jobId, 42);
			assert.equal(received.length, 2);
			assert.equal(received[1].contentType, 'application/ipp');
			const parsedReq = parseIppResponse(received[1].body);
			assert.equal(parsedReq.attributes.job.copies, 2);
			assert.equal(parsedReq.attributes.job.sides, 'two-sided-long-edge');
			assert.equal(parsedReq.attributes.job.media, 'na_legal_8.5x14in');
			assert.equal(parsedReq.attributes.job['print-color-mode'], 'color');
		} finally {
			await new Promise((resolve) => mockIpp.close(resolve));
		}
	});

	it('has zero Tailwind Play CDN or static external stylesheet references in public/', () => {
		const publicDir = path.join(__dirname, '..', 'public');
		for (const file of ['index.html', 'kiosk.html', 'styles.css']) {
			const content = fs.readFileSync(path.join(publicDir, file), 'utf8');
			assert.doesNotMatch(content, /cdn\.tailwindcss\.com/i, `${file} must not load Tailwind Play CDN`);
			assert.doesNotMatch(content, /<script[^>]+src=["']https?:\/\//i, `${file} must not statically load external scripts`);
			assert.doesNotMatch(content, /<link[^>]+href=["']https?:\/\//i, `${file} must not load external stylesheets`);
		}
	});

	it('marks printer not ready on offline-report reason or missing application/pdf support', async () => {
		const { TAG_MIME_MEDIA_TYPE } = require('../printer');
		let scenario = 'offline';
		const mockIpp = http.createServer((req, res) => {
			req.resume();
			req.on('end', () => {
				const attrs = scenario === 'offline'
					? [
						encodeAttr(TAG_ENUM, 'printer-state', 3),
						encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
						encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'offline-report'),
						encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format-supported', 'application/pdf'),
					]
					: [
						encodeAttr(TAG_ENUM, 'printer-state', 3),
						encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
						encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'none'),
						encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format-supported', 'image/urf'),
					];
				const reply = Buffer.concat([
					Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
					Buffer.from([0x01]),
					Buffer.from([0x04]),
					...attrs,
					Buffer.from([0x03]),
				]);
				res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
				res.end(reply);
			});
		});

		await new Promise((resolve) => mockIpp.listen(0, '127.0.0.1', resolve));
		try {
			const port = mockIpp.address().port;
			const cfg = { mode: 'ipp', ip: '127.0.0.1', port, uri: `ipp://127.0.0.1:${port}/ipp/print`, allowInsecureTls: false };

			scenario = 'offline';
			const r1 = await checkPrinterReady(cfg);
			assert.equal(r1.ready, false);
			assert.deepEqual(r1.fatalReasons, ['offline']);

			scenario = 'no-pdf';
			const r2 = await checkPrinterReady(cfg);
			assert.equal(r2.ready, false);
			assert.equal(r2.pdfSupported, false);
		} finally {
			await new Promise((resolve) => mockIpp.close(resolve));
		}
	});

	it('probes TCP reachability in pjl mode', async () => {
		const net = require('node:net');
		const tcpServer = net.createServer((sock) => sock.end());
		await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
		const openPort = tcpServer.address().port;
		try {
			const up = await checkPrinterReady({ mode: 'pjl', ip: '127.0.0.1', port: openPort });
			assert.equal(up.ready, true);
		} finally {
			await new Promise((resolve) => tcpServer.close(resolve));
		}
		const down = await checkPrinterReady({ mode: 'pjl', ip: '127.0.0.1', port: openPort });
		assert.equal(down.ready, false);
	});
});

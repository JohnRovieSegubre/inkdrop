const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { PDFDocument } = require('pdf-lib');
const sharp = require('sharp');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-test-'));
process.env.NODE_ENV = 'test';
process.env.MOCK_PAYMENTS = 'true';
process.env.INKDROP_UPLOADS_DIR = path.join(tmpRoot, 'secure_prints');
process.env.INKDROP_CODES_FILE = path.join(tmpRoot, 'print_codes.json');
process.env.INKDROP_DB_FILE = path.join(tmpRoot, 'inkdrop.sqlite');
process.env.PROMO_VOUCHERS = 'FREE100:100%,HALF50:50%,SAVE100:100';
process.env.INKDROP_AUDIT_LOG = path.join(tmpRoot, 'deletion_audit.jsonl');
process.env.INKDROP_METRICS_FILE = path.join(tmpRoot, 'pilot_metrics.jsonl');
process.env.INKDROP_RECEIPTS_FILE = path.join(tmpRoot, 'receipts.jsonl');
process.env.LOOKUP_RATE_LIMIT = '100';
process.env.UPLOAD_RATE_LIMIT = '100';
process.env.PAYMENT_RATE_LIMIT = '100';
process.env.SUPPORT_CONTACT = 'desk@inkdrop.local';

const {
	app,
	store,
	parsePromoVouchers,
	calculateAmountCents,
	sanitizeOriginalName,
	hasPdfMagicBytes,
	hasHeifMagicBytes,
	cleanupExpiredJobs,
	sweepStuckPreAuths,
	recordReceipt,
	findReceiptByRef,
	convertImageToPdf,
	fitImageToPaper,
	refitPdfForPaper,
	formatPaymentReference,
	voidPreAuthByRef,
} = require('../server');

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
	if (store && typeof store.close === 'function') store.close();
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('InkDrop pricing & helpers', () => {
	it('applies stepped 1st-page pricing, ignores duplex on 1-page docs, and computes 5% GST', () => {
		const res = calculateAmountCents({
			numPages: 1,
			copies: 1,
			isColor: false,
			paperSize: 'letter',
			isDuplex: true,
		});
		assert.equal(res.effectiveDuplex, false);
		assert.equal(res.subtotalCents, 109);
		assert.equal(res.taxCents, 5);
		assert.equal(res.totalCents, 114);
		assert.equal(res.finalAmountInCents, 114);
		assert.equal(res.taxLabel, 'GST');
		assert.equal(res.taxRateBps, 500);
		assert.equal(res.taxInclusive, false);
	});

	it('applies stepped 1st-page color, legal multiplier, duplex discount, and 5% GST on multi-page docs', () => {
		const res = calculateAmountCents({
			numPages: 2,
			copies: 3,
			isColor: true,
			paperSize: 'legal',
			isDuplex: true,
		});
		assert.equal(res.effectiveDuplex, true);
		// (129 + 50) * 1.25 * 0.95 * 3 = 637.6875 -> 638 cents subtotal; 5% GST = 32 cents; total = 670 cents
		assert.equal(res.subtotalCents, 638);
		assert.equal(res.taxCents, 32);
		assert.equal(res.totalCents, 670);
		assert.equal(res.finalAmountInCents, 670);
	});

	it('sanitizes uploaded filenames safely', () => {
		assert.equal(sanitizeOriginalName('../../evil\r\nname.pdf', 'fallback.pdf'), 'evilname.pdf');
	});

	it('formats short uppercase payment references from PaymentIntent IDs', () => {
		assert.equal(formatPaymentReference('pi_3Qabc123_xy9Z'), '23XY9Z');
		assert.equal(formatPaymentReference('pi_mock_1700000000000_123456'), '123456');
		assert.equal(formatPaymentReference(''), null);
	});

	it('auto-orients landscape/portrait images and re-fits image PDFs to Legal paper', async () => {
		const wideFit = fitImageToPaper(1600, 900, 'letter');
		assert.equal(wideFit.orientation, 'landscape');
		assert.equal(wideFit.pageWidth, 792);
		assert.equal(wideFit.pageHeight, 612);

		const tallFit = fitImageToPaper(800, 1200, 'letter');
		assert.equal(tallFit.orientation, 'portrait');
		assert.equal(tallFit.pageWidth, 612);
		assert.equal(tallFit.pageHeight, 792);

		const widePng = await sharp({
			create: { width: 400, height: 200, channels: 3, background: { r: 255, g: 107, b: 0 } },
		}).png().toBuffer();
		const letterPdf = await convertImageToPdf(widePng, 'letter');
		const letterDoc = await PDFDocument.load(letterPdf);
		const letterSize = letterDoc.getPages()[0].getSize();
		assert.equal(letterSize.width, 792);
		assert.equal(letterSize.height, 612);

		const legalPdf = await refitPdfForPaper(letterPdf, 'legal');
		const legalDoc = await PDFDocument.load(legalPdf);
		const legalSize = legalDoc.getPages()[0].getSize();
		assert.equal(legalSize.width, 1008);
		assert.equal(legalSize.height, 612);

		const tallPng = await sharp({
			create: { width: 200, height: 400, channels: 3, background: { r: 20, g: 120, b: 220 } },
		}).png().toBuffer();
		const tallLetterPdf = await convertImageToPdf(tallPng, 'letter');
		const tallLegalPdf = await refitPdfForPaper(tallLetterPdf, 'legal');
		const tallLegalDoc = await PDFDocument.load(tallLegalPdf);
		const tallLegalSize = tallLegalDoc.getPages()[0].getSize();
		assert.equal(tallLegalSize.width, 612);
		assert.equal(tallLegalSize.height, 1008);
	});
});

describe('InkDrop HTTP endpoints', () => {
	it('serves /config with mockPayments, maxUploadMb, jobTtlMinutes, supportContact, and pricing metadata', async () => {
		const r = await fetch(`${baseUrl}/config`);
		assert.equal(r.status, 200);
		const j = await r.json();
		assert.equal(j.mockPayments, true);
		assert.equal(j.maxUploadMb, 25);
		assert.equal(j.jobTtlMinutes, 120);
		assert.equal(j.supportContact, 'desk@inkdrop.local');
		assert.equal(j.pricing.firstPageBw, 109);
		assert.equal(j.pricing.firstPageColor, 129);
		assert.equal(j.pricing.minChargeCents, 109);
		assert.equal(j.pricing.minChargeDollars, 1.09);
		assert.equal(j.pricing.currency, 'cad');
		assert.equal(j.pricing.taxRateBps, 500);
		assert.equal(j.pricing.taxLabel, 'GST');
		assert.equal(j.pricing.taxInclusive, false);
	});

	it('handles PDF upload without priceQuote, validates copies, and completes mock pay + print with receipt ref', async () => {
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

		// Lookup shows originalName, alreadyPaid=false, and ISO expiresAt
		const details = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode }),
		});
		assert.equal(details.status, 200);
		const dJson = await details.json();
		assert.equal('filename' in dJson, false, 'internal storage filename must not be exposed');
		assert.equal(dJson.originalName, 'resume-final.pdf');
		assert.equal(dJson.numPages, 2);
		assert.equal(dJson.alreadyPaid, false);
		assert.equal(dJson.paymentReference, null);
		assert.ok(!Number.isNaN(Date.parse(dJson.expiresAt)));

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
		assert.equal(piJson.subtotalCents, 638);
		assert.equal(piJson.taxCents, 32);
		assert.equal(piJson.totalCents, 670);
		assert.equal(piJson.finalAmount, 670);
		assert.equal(piJson.taxLabel, 'GST');

		// Print + secure delete + receipt reference & support contact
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
		assert.match(prJson.paymentReference, /^[A-Z0-9]{6}$/);
		assert.equal(prJson.supportContact, 'desk@inkdrop.local');

		// Job should be deleted after print
		const afterPrint = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode }),
		});
		assert.equal(afterPrint.status, 404);
	});

	it('accepts PNG image upload, converts it to a 1-page PDF, and prints on Legal paper', async () => {
		const pngBuf = await sharp({
			create: { width: 200, height: 100, channels: 3, background: { r: 255, g: 107, b: 0 } },
		}).png().toBuffer();

		const form = new FormData();
		form.append('file', new Blob([pngBuf], { type: 'image/png' }), 'photo.png');

		const up = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(up.status, 200);
		const upJson = await up.json();
		assert.equal(upJson.numPages, 1);
		assert.equal(upJson.isImage, true);
		assert.equal(upJson.originalName, 'photo.png');

		const pi = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode, copies: 1, isColor: true, paperSize: 'legal', isDuplex: false }),
		});
		assert.equal(pi.status, 200);

		const pr = await fetch(`${baseUrl}/print`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: upJson.printCode }),
		});
		assert.equal(pr.status, 200);
		const prJson = await pr.json();
		assert.equal(prJson.printOptions.paperSize, 'Legal');
	});

	it('protects paid unprinted jobs from normal TTL cleanup while purging unpaid and >24h paid jobs', () => {
		const codesFile = process.env.INKDROP_CODES_FILE;
		const uploadsDir = process.env.INKDROP_UPLOADS_DIR;
		const now = Date.now();
		const threeHoursAgo = now - 3 * 60 * 60 * 1000;
		const thirtyHoursAgo = now - 30 * 60 * 60 * 1000;

		const files = {
			unpaidExpired: path.join(uploadsDir, 'unpaid-expired.pdf'),
			paidProtected: path.join(uploadsDir, 'paid-protected.pdf'),
			paidTooOld: path.join(uploadsDir, 'paid-too-old.pdf'),
		};
		for (const fp of Object.values(files)) fs.writeFileSync(fp, '%PDF-1.4\n%%EOF');

		const existing = fs.existsSync(codesFile) ? JSON.parse(fs.readFileSync(codesFile, 'utf8') || '{}') : {};
		existing['900001'] = { filename: 'unpaid-expired.pdf', originalName: 'u.pdf', numPages: 1, createdAt: threeHoursAgo };
		existing['900002'] = {
			filename: 'paid-protected.pdf',
			originalName: 'p.pdf',
			numPages: 1,
			createdAt: threeHoursAgo,
			paid: true,
			paidAt: threeHoursAgo,
			paymentIntentId: 'pi_test_ABC123',
			paymentReference: 'ABC123',
		};
		existing['900003'] = {
			filename: 'paid-too-old.pdf',
			originalName: 'old.pdf',
			numPages: 1,
			createdAt: thirtyHoursAgo,
			paid: true,
			paidAt: thirtyHoursAgo,
			paymentIntentId: 'pi_test_OLD999',
			paymentReference: 'OLD999',
		};
		fs.writeFileSync(codesFile, JSON.stringify(existing, null, 2));

		cleanupExpiredJobs();

		const after = JSON.parse(fs.readFileSync(codesFile, 'utf8'));
		assert.equal('900001' in after, false, 'Unpaid expired job should be removed');
		assert.equal(fs.existsSync(files.unpaidExpired), false);

		assert.equal('900002' in after, true, 'Paid unprinted job within 24h must be preserved');
		assert.equal(after['900002'].expiredUnprinted, true);
		assert.equal(fs.existsSync(files.paidProtected), true);

		assert.equal('900003' in after, false, 'Paid job older than 24h retention should be purged');
		assert.equal(fs.existsSync(files.paidTooOld), false);

		// Clean up test entry
		delete after['900002'];
		fs.writeFileSync(codesFile, JSON.stringify(after, null, 2));
		if (fs.existsSync(files.paidProtected)) fs.unlinkSync(files.paidProtected);
	});

	it('surfaces alreadyPaid and paymentReference on /get-job-details and blocks double payment with 409', async () => {
		const codesFile = process.env.INKDROP_CODES_FILE;
		const uploadsDir = process.env.INKDROP_UPLOADS_DIR;
		const fp = path.join(uploadsDir, 'already-paid-retry.pdf');
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		fs.writeFileSync(fp, await doc.save());

		const existing = fs.existsSync(codesFile) ? JSON.parse(fs.readFileSync(codesFile, 'utf8') || '{}') : {};
		existing['888777'] = {
			filename: 'already-paid-retry.pdf',
			originalName: 'boarding-pass.pdf',
			numPages: 1,
			createdAt: Date.now(),
			paid: true,
			paidAt: Date.now(),
			paymentIntentId: 'pi_mock_1700000000000_888777',
			paymentReference: '888777',
			printOptions: { copies: '1', isColor: 'false', paperSize: 'letter', isDuplex: 'false' },
		};
		fs.writeFileSync(codesFile, JSON.stringify(existing, null, 2));

		const details = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: '888777' }),
		});
		assert.equal(details.status, 200);
		const dJson = await details.json();
		assert.equal(dJson.alreadyPaid, true);
		assert.equal(dJson.paymentReference, '888777');

		const dupPay = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: '888777', copies: 1, isColor: false, paperSize: 'letter', isDuplex: false }),
		});
		assert.equal(dupPay.status, 409);
		const dupJson = await dupPay.json();
		assert.equal(dupJson.alreadyPaid, true);
		assert.equal(dupJson.paymentReference, '888777');
		assert.equal(dupJson.supportContact, 'desk@inkdrop.local');

		// Retry /print succeeds and cleans up
		const retry = await fetch(`${baseUrl}/print`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: '888777' }),
		});
		assert.equal(retry.status, 200);
		const retryJson = await retry.json();
		assert.equal(retryJson.success, true);
		assert.equal(retryJson.paymentReference, '888777');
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

	it('rejects spoofed PDF uploads missing %PDF- magic bytes', async () => {
		assert.equal(hasPdfMagicBytes(Buffer.from('%PDF-1.7')), true);
		assert.equal(hasPdfMagicBytes(Buffer.from('<html>not a pdf</html>')), false);

		const fakeForm = new FormData();
		fakeForm.append('file', new Blob(['not really a pdf'], { type: 'application/pdf' }), 'spoof.pdf');
		const fakeRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: fakeForm });
		assert.equal(fakeRes.status, 400);
		const fj = await fakeRes.json();
		assert.match(fj.error, /Invalid PDF file header/i);
	});

	it('sets baseline security headers and fails closed on unconfigured /webhooks/stripe', async () => {
		const r = await fetch(`${baseUrl}/health`);
		assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
		assert.equal(r.headers.get('x-frame-options'), 'DENY');
		assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
		assert.match(r.headers.get('content-security-policy') || '', /default-src 'self'/);

		const wh = await fetch(`${baseUrl}/webhooks/stripe`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: 'evt_test' }),
		});
		assert.equal(wh.status, 503);
	});

	it('enforces /webhooks/stripe signature verification and /upload + /create-payment-intent rate limits', async () => {
		const savedSecret = process.env.STRIPE_WEBHOOK_SECRET;
		const savedUploadLimit = process.env.UPLOAD_RATE_LIMIT;
		const savedPaymentLimit = process.env.PAYMENT_RATE_LIMIT;
		process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret_123';
		process.env.UPLOAD_RATE_LIMIT = '1';
		process.env.PAYMENT_RATE_LIMIT = '1';

		const serverPath = require.resolve('../server');
		const prevCached = require.cache[serverPath];
		delete require.cache[serverPath];
		let isolatedServer;
		try {
			const { app: isolatedApp } = require('../server');
			await new Promise((resolve) => {
				isolatedServer = isolatedApp.listen(0, '127.0.0.1', resolve);
			});
			const isoUrl = `http://127.0.0.1:${isolatedServer.address().port}`;

			// Missing signature header -> 400
			const noSig = await fetch(`${isoUrl}/webhooks/stripe`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id: 'evt_1' }),
			});
			assert.equal(noSig.status, 400);

			// Invalid signature header -> 400
			const badSig = await fetch(`${isoUrl}/webhooks/stripe`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Stripe-Signature': 't=123,v1=deadbeef',
				},
				body: JSON.stringify({ id: 'evt_2' }),
			});
			assert.equal(badSig.status, 400);

			// /upload rate limit -> 2nd request gets 429
			const f1 = new FormData();
			f1.append('file', new Blob(['bad'], { type: 'application/pdf' }), 'a.pdf');
			const u1 = await fetch(`${isoUrl}/upload`, { method: 'POST', body: f1 });
			assert.equal(u1.status, 400);
			const f2 = new FormData();
			f2.append('file', new Blob(['bad'], { type: 'application/pdf' }), 'b.pdf');
			const u2 = await fetch(`${isoUrl}/upload`, { method: 'POST', body: f2 });
			assert.equal(u2.status, 429);

			// /create-payment-intent rate limit -> 2nd request gets 429
			const p1 = await fetch(`${isoUrl}/create-payment-intent`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ printCode: 'bad' }),
			});
			assert.equal(p1.status, 400);
			const p2 = await fetch(`${isoUrl}/create-payment-intent`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ printCode: 'bad' }),
			});
			assert.equal(p2.status, 429);
		} finally {
			if (isolatedServer) await new Promise((resolve) => isolatedServer.close(resolve));
			require.cache[serverPath] = prevCached;
			if (savedSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
			else process.env.STRIPE_WEBHOOK_SECRET = savedSecret;
			process.env.UPLOAD_RATE_LIMIT = savedUploadLimit;
			process.env.PAYMENT_RATE_LIMIT = savedPaymentLimit;
		}
	});
});

describe('Printer adapter (IPP & PJL) and zero-CDN frontend', () => {
	const http = require('node:http');
	const {
		IPP_OP_VALIDATE_JOB,
		IPP_OP_GET_JOB_ATTRIBUTES,
		IPP_OP_GET_PRINTER_ATTRIBUTES,
		IPP_OP_PRINT_JOB,
		TAG_ENUM,
		TAG_BOOLEAN,
		TAG_KEYWORD,
		TAG_INTEGER,
		encodeAttr,
		parseIppResponse,
		buildPjlJob,
		checkPrinterReady,
		validatePrintJob,
		getJobAttributes,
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

	it('parses inline scripts in index.html & kiosk.html and renders offline SVG QR codes cleanly', () => {
		const publicDir = path.join(__dirname, '..', 'public');
		const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
		const kioskHtml = fs.readFileSync(path.join(publicDir, 'kiosk.html'), 'utf8');

		const indexScript = indexHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
		const kioskScript = kioskHtml.match(/<script>([\s\S]*?)<\/script>/)[1];

		// Syntax check both inline scripts
		new vm.Script(indexScript, { filename: 'public/index.html' });
		new vm.Script(kioskScript, { filename: 'public/kiosk.html' });

		// Verify key P0/P1 DOM hooks exist
		for (const id of ['printer-status-pill', 'copy-code-button', 'expiry-hint']) {
			assert.match(indexHtml, new RegExp(`id=["']${id}["']`));
		}
		for (const id of ['printer-status-banner', 'code-keypad', 'upload-qr-container', 'idle-modal', 'already-paid-banner', 'pricing-breakdown', 'receipt-ref', 'support-contact']) {
			assert.match(kioskHtml, new RegExp(`id=["']${id}["']`));
		}

		// Extract and execute the pure-JS QR encoder from kiosk.html
		const qrBlockMatch = kioskScript.match(/const QR = \(\(\) => \{[\s\S]*?return \{ renderSvg \};\s*\}\)\(\);/);
		assert.ok(qrBlockMatch, 'QR encoder block should exist in kiosk.html');
		const qrCtx = vm.createContext({ TextEncoder, Uint8Array, Int8Array, Array, Math, Infinity });
		const QR = vm.runInContext(`${qrBlockMatch[0]}; QR;`, qrCtx);

		const lanSvg = QR.renderSvg('http://192.168.1.50:3000/');
		assert.ok(lanSvg && lanSvg.startsWith('<svg ') && lanSvg.includes('<path d="M'), 'LAN URL should render a valid QR SVG');

		const httpsSvg = QR.renderSvg('https://print.inkdrop-kiosk.example.com/');
		assert.ok(httpsSvg && httpsSvg.startsWith('<svg '), 'HTTPS URL should render a valid QR SVG');

		const tooLong = QR.renderSvg('https://example.com/' + 'a'.repeat(130));
		assert.equal(tooLong, null, 'URLs exceeding V6 EC-L byte capacity should return null for text fallback');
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

	it('parses printer capabilities and executes IPP Validate-Job (0x0004) and Get-Job-Attributes (0x0009)', async () => {
		const { TAG_MIME_MEDIA_TYPE } = require('../printer');
		let rejectValidate = false;
		const opsSeen = [];
		const mockIpp = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => {
				const buf = Buffer.concat(chunks);
				const opId = buf.readUInt16BE(2);
				opsSeen.push(opId);

				if (opId === IPP_OP_GET_PRINTER_ATTRIBUTES) {
					const reply = Buffer.concat([
						Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
						Buffer.from([0x01]),
						Buffer.from([0x04]),
						encodeAttr(TAG_ENUM, 'printer-state', 3),
						encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
						encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'none'),
						encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format-supported', 'application/pdf'),
						encodeAttr(TAG_KEYWORD, 'sides-supported', 'one-sided'),
						encodeAttr(TAG_KEYWORD, 'sides-supported', 'two-sided-long-edge'),
						encodeAttr(TAG_KEYWORD, 'media-supported', 'na_letter_8.5x11in'),
						encodeAttr(TAG_BOOLEAN, 'color-supported', false),
						Buffer.from([0x03]),
					]);
					res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
					return res.end(reply);
				}

				if (opId === IPP_OP_VALIDATE_JOB) {
					const statusHi = rejectValidate ? 0x04 : 0x00;
					const statusLo = rejectValidate ? 0x0b : 0x00; // 0x040b client-error-attributes-or-values-not-supported
					const reply = Buffer.concat([
						Buffer.from([0x02, 0x00, statusHi, statusLo, 0x00, 0x00, 0x00, 0x01]),
						Buffer.from([0x01]),
						...(rejectValidate ? [Buffer.from([0x05]), encodeAttr(TAG_KEYWORD, 'print-color-mode', 'color')] : []),
						Buffer.from([0x03]),
					]);
					res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
					return res.end(reply);
				}

				if (opId === IPP_OP_GET_JOB_ATTRIBUTES) {
					const reply = Buffer.concat([
						Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
						Buffer.from([0x01]),
						Buffer.from([0x02]),
						encodeAttr(TAG_INTEGER, 'job-id', 77),
						encodeAttr(TAG_ENUM, 'job-state', 9),
						encodeAttr(TAG_KEYWORD, 'job-state-reasons', 'job-completed-successfully'),
						encodeAttr(TAG_INTEGER, 'job-impressions-completed', 4),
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

			const status = await checkPrinterReady(cfg);
			assert.equal(status.ready, true);
			assert.equal(status.capabilities.duplexSupported, true);
			assert.equal(status.capabilities.legalSupported, false);
			assert.equal(status.capabilities.colorSupported, false);

			const okVal = await validatePrintJob({ jobName: 'doc.pdf', printOptions: { copies: 1, paperSize: 'Letter', duplex: 'DuplexNoTumble', color: 'monochrome' } }, cfg);
			assert.equal(okVal.valid, true);

			rejectValidate = true;
			const badVal = await validatePrintJob({ jobName: 'doc.pdf', printOptions: { copies: 1, paperSize: 'Letter', duplex: 'None', color: 'color' } }, cfg);
			assert.equal(badVal.valid, false);
			assert.equal(badVal.unsupportedAttributes['print-color-mode'], 'color');

			const job = await getJobAttributes(77, cfg);
			assert.equal(job.ok, true);
			assert.equal(job.jobState, 9);
			assert.equal(job.jobStateName, 'completed');
			assert.equal(job.impressionsCompleted, 4);
			assert.deepEqual(job.jobStateReasons, ['job-completed-successfully']);

			assert.deepEqual(opsSeen, [
				IPP_OP_GET_PRINTER_ATTRIBUTES,
				IPP_OP_VALIDATE_JOB,
				IPP_OP_VALIDATE_JOB,
				IPP_OP_GET_JOB_ATTRIBUTES,
			]);
		} finally {
			await new Promise((resolve) => mockIpp.close(resolve));
		}
	});
});

describe('PR #6: Trust copy, semantic tokens, orphan sweep, zero-PII audit & pilot metrics', () => {
	it('sweeps orphaned stale files and keeps deletion audit strictly non-PII', () => {
		const uploadsDir = process.env.INKDROP_UPLOADS_DIR;
		const auditFile = process.env.INKDROP_AUDIT_LOG;
		const orphanPath = path.join(uploadsDir, 'secret-orphan-resume.pdf');
		fs.writeFileSync(orphanPath, '%PDF-1.4\n%%EOF');
		const staleTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
		fs.utimesSync(orphanPath, staleTime, staleTime);

		cleanupExpiredJobs();

		assert.equal(fs.existsSync(orphanPath), false, 'Orphan file older than TTL must be swept');
		const rawAudit = fs.readFileSync(auditFile, 'utf8');
		assert.match(rawAudit, /"reason":"orphan_sweep"/);
		assert.doesNotMatch(rawAudit, /secret-orphan-resume\.pdf/, 'Audit log must not contain filenames');
		assert.doesNotMatch(rawAudit, /printCode/, 'Audit log must not contain print codes');
	});

	it('serves aggregated zero-PII pilot metrics at GET /metrics/pilot', async () => {
		const r = await fetch(`${baseUrl}/metrics/pilot`);
		assert.equal(r.status, 200);
		const m = await r.json();
		assert.ok(m.mockJobsExcluded >= 3, 'Should exclude mock-mode print jobs from live CRA totals');
		assert.equal(typeof m.uploadedJobs, 'number');
		assert.equal(typeof m.uploadToPaidConversionRate, 'number');
		assert.ok(m.deletionEvents >= 1);
		assert.equal(m.deletionByReason.orphan_sweep >= 1, true);
		assert.equal(m.deletionByReason.printed >= 1, true);
	});

	it('includes upfront trust copy in index.html and semantic tokens in styles.css', () => {
		const publicDir = path.join(__dirname, '..', 'public');
		const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
		const stylesCss = fs.readFileSync(path.join(publicDir, 'styles.css'), 'utf8');
		assert.match(indexHtml, /id=["']trust-copy["']/);
		assert.match(indexHtml, /deleted automatically/i);
		assert.match(stylesCss, /--color-accent:/);
		assert.match(stylesCss, /--color-surface:/);
		assert.match(stylesCss, /--color-danger:/);
		assert.match(stylesCss, /\.trust-note\s*\{/);
	});
});


describe('Sprint 2 Pilot-Must bundle', () => {
	it('validates HEIC/HEIF magic bytes, rejects spoofed HEIC, and returns Office fallback guidance', async () => {
		assert.equal(hasHeifMagicBytes(Buffer.from('not a heic file')), false);
		const validHeicHeader = Buffer.concat([
			Buffer.from([0x00, 0x00, 0x00, 0x18]),
			Buffer.from('ftypheic', 'ascii'),
			Buffer.alloc(16),
		]);
		assert.equal(hasHeifMagicBytes(validHeicHeader), true);

		const spoofForm = new FormData();
		spoofForm.append('file', new Blob([Buffer.from('fake-bytes')], { type: 'image/heic' }), 'fake.heic');
		const spoofRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: spoofForm });
		assert.equal(spoofRes.status, 400);
		const spoofBody = await spoofRes.json();
		assert.match(spoofBody.error, /HEIC\/HEIF/i);

		// Corrupt/truncated DOCX container is rejected cleanly with 400
		const docxForm = new FormData();
		docxForm.append(
			'file',
			new Blob([Buffer.from('PK\x03\x04dummy')], {
				type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			}),
			'resume.docx'
		);
		const docxRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: docxForm });
		assert.equal(docxRes.status, 400);
		const docxBody = await docxRes.json();
		assert.equal(docxBody.errorCode, 'INVALID_FILE_HEADER');

		// Unsupported Apple iWork (.pages) returns export-as-PDF guidance
		const pagesForm = new FormData();
		pagesForm.append('file', new Blob([Buffer.from('dummy')], { type: 'application/octet-stream' }), 'resume.pages');
		const pagesRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: pagesForm });
		assert.equal(pagesRes.status, 400);
		const pagesBody = await pagesRes.json();
		assert.match(pagesBody.error, /PDF/i);

		// Valid HEIC header either converts (if libheif+HEVC installed) or fails gracefully with 415 (never 500)
		const realHdrForm = new FormData();
		realHdrForm.append('file', new Blob([validHeicHeader], { type: 'image/heic' }), 'iphone-photo.heic');
		const heicRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: realHdrForm });
		assert.ok([200, 415].includes(heicRes.status), `expected 200 or 415, got ${heicRes.status}`);
		if (heicRes.status === 415) {
			const heicBody = await heicRes.json();
			assert.match(heicBody.error, /JPG or PDF/i);
		}
	});

	it('records zero-PII itemized GST/HST receipts and serves printable HTML + JSON at /receipt/:ref', async () => {
		const ref = 'TST234';
		recordReceipt({
			ref,
			numPages: 2,
			copies: 1,
			isColor: false,
			paperSize: 'letter',
			isDuplex: false,
			subtotalCents: 134,
			taxCents: 7,
			totalCents: 141,
			taxLabel: 'GST',
			taxRateBps: 500,
			taxInclusive: false,
			currency: 'cad',
			businessTaxId: '123456789RT0001',
			supportContact: 'help@inkdrop.example',
			protocol: 'simulate',
		});

		const badRes = await fetch(`${baseUrl}/receipt/invalid!!`);
		assert.equal(badRes.status, 400);

		const missRes = await fetch(`${baseUrl}/receipt/ZZZZZ9`);
		assert.equal(missRes.status, 404);

		const jsonRes = await fetch(`${baseUrl}/receipt/${ref}?format=json`);
		assert.equal(jsonRes.status, 200);
		const jsonBody = await jsonRes.json();
		assert.equal(jsonBody.ref, ref);
		assert.equal(jsonBody.subtotalCents, 134);
		assert.equal(jsonBody.taxCents, 7);
		assert.equal(jsonBody.totalCents, 141);
		assert.equal(jsonBody.businessTaxId, '123456789RT0001');
		assert.equal('originalName' in jsonBody, false);
		assert.equal('filename' in jsonBody, false);
		assert.equal('email' in jsonBody, false);

		const htmlRes = await fetch(`${baseUrl}/receipt/${ref}`);
		assert.equal(htmlRes.status, 200);
		const html = await htmlRes.text();
		assert.match(html, /Itemized Print Receipt/);
		assert.match(html, /TST234/);
		assert.match(html, /123456789RT0001/);
		assert.match(html, /help@inkdrop\.example/);
	});

	it('exposes CRA CA$30,000 rolling 4-quarter tracker and net-margin estimate on GET /metrics/pilot', async () => {
		const res = await fetch(`${baseUrl}/metrics/pilot`);
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.craTracker.thresholdCents, 3000000);
		assert.equal(typeof body.craTracker.rolling4QGrossRevenueCents, 'number');
		assert.equal(typeof body.craTracker.thresholdPct, 'number');
		assert.equal(typeof body.craTracker.thresholdExceeded, 'boolean');
		assert.match(body.craTracker.actionNote, /CA\$30,000|threshold/i);
		assert.equal(typeof body.marginEstimate.estimatedStripeFeeCents, 'number');
		assert.equal(typeof body.marginEstimate.estimatedConsumablesCents, 'number');
		assert.equal(typeof body.marginEstimate.estimatedNetContributionCents, 'number');
		assert.match(body.marginEstimate.reconciliationNote, /Stripe balance transactions/i);
	});

	it('voids stuck requires_capture PaymentIntents older than 24h via sweepStuckPreAuths', async () => {
		const codes = fs.existsSync(process.env.INKDROP_CODES_FILE) ? JSON.parse(fs.readFileSync(process.env.INKDROP_CODES_FILE, 'utf8')) : {};
		const oldTs = Date.now() - 25 * 60 * 60 * 1000;
		codes['888777'] = {
			filename: 'stuck-test.pdf',
			originalName: 'stuck.pdf',
			numPages: 1,
			createdAt: oldTs,
			paidAt: oldTs,
			paymentAuthorized: true,
			paid: false,
			printed: false,
			paymentIntentId: 'pi_live_stuck_test_1',
		};
		fs.writeFileSync(process.env.INKDROP_CODES_FILE, JSON.stringify(codes, null, 2), 'utf8');

		const cancelledIds = [];
		const fakeStripe = {
			paymentIntents: {
				retrieve: async (id) => ({ id, status: 'requires_capture' }),
				cancel: async (id) => {
					cancelledIds.push(id);
					return { id, status: 'canceled' };
				},
			},
		};

		const sweepRes = await sweepStuckPreAuths({
			nowMs: Date.now(),
			stripeClient: fakeStripe,
			staleMs: 24 * 60 * 60 * 1000,
		});
		assert.equal(sweepRes.voided, 1);
		assert.deepEqual(cancelledIds, ['pi_live_stuck_test_1']);

		const updated = JSON.parse(fs.readFileSync(process.env.INKDROP_CODES_FILE, 'utf8'));
		assert.equal(updated['888777'].paymentAuthorized, false);
		assert.equal(updated['888777'].lastPaymentEvent, 'preauth_auto_voided');
		delete updated['888777'];
		fs.writeFileSync(process.env.INKDROP_CODES_FILE, JSON.stringify(updated, null, 2), 'utf8');
	});

	it('ships printable zero-CDN placard.html and phone-side pricing preview + HEIC accept on index.html', () => {
		const placardHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'placard.html'), 'utf8');
		assert.match(placardHtml, /Print Placard/);
		assert.doesNotMatch(placardHtml.replace('http://www.w3.org/2000/svg', ''), /https?:\/\//i);
		const scriptMatch = placardHtml.match(/<script>([\s\S]*?)<\/script>/);
		assert.ok(scriptMatch, 'placard.html should contain an inline script');
		new Function(scriptMatch[1]);

		const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
		assert.match(indexHtml, /pricing-preview/);
		assert.match(indexHtml, /image\/heic/);
		assert.doesNotMatch(indexHtml, /placard\.html/);
	});

	it('carries over phone-side preferredOptions from /upload to /get-job-details and includes PR #7 UX bug fixes in kiosk.html & index.html', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		const pdfBytes = Buffer.from(await doc.save());

		const form = new FormData();
		form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'carryover.pdf');
		form.append('preferredCopies', '4');
		form.append('preferredColor', 'color');
		form.append('preferredPaper', 'legal');
		form.append('preferredDuplex', 'true');

		const upRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(upRes.status, 200);
		const { printCode } = await upRes.json();

		const detRes = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode }),
		});
		assert.equal(detRes.status, 200);
		const det = await detRes.json();
		assert.deepEqual(det.preferredOptions, {
			copies: 4,
			isColor: true,
			paperSize: 'legal',
			isDuplex: true,
		});

		const kioskHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'kiosk.html'), 'utf8');
		for (const token of ['firstPageBw', 'firstPageColor', 'taxRateBps', 'receipt-qr-card', 'receipt-qr-container', 'receipt-link', 'pause-reset-button', 'paymentVoided', 'preferredOptions']) {
			assert.match(kioskHtml, new RegExp(token), `kiosk.html should include ${token}`);
		}

		const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
		for (const token of ['office-guide-box', 'office-retry-btn', 'OFFICE_EXT_RE', 'preferredCopies']) {
			assert.match(indexHtml, new RegExp(token), `index.html should include ${token}`);
		}
	});

	it('carries over phone-side preferredOptions from /upload to /get-job-details and includes PR #7 UX bug fixes in kiosk.html & index.html', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		const pdfBytes = Buffer.from(await doc.save());

		const form = new FormData();
		form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'carryover.pdf');
		form.append('preferredCopies', '4');
		form.append('preferredColor', 'color');
		form.append('preferredPaper', 'legal');
		form.append('preferredDuplex', 'true');

		const upRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(upRes.status, 200);
		const { printCode } = await upRes.json();

		const detRes = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode }),
		});
		assert.equal(detRes.status, 200);
		const det = await detRes.json();
		assert.deepEqual(det.preferredOptions, {
			copies: 4,
			isColor: true,
			paperSize: 'legal',
			isDuplex: true,
		});

		const kioskHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'kiosk.html'), 'utf8');
		for (const token of ['firstPageBw', 'firstPageColor', 'taxRateBps', 'receipt-qr-card', 'receipt-qr-container', 'receipt-link', 'pause-reset-button', 'paymentVoided', 'preferredOptions']) {
			assert.match(kioskHtml, new RegExp(token), `kiosk.html should include ${token}`);
		}

		const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
		for (const token of ['office-guide-box', 'office-retry-btn', 'OFFICE_EXT_RE', 'preferredCopies']) {
			assert.match(indexHtml, new RegExp(token), `index.html should include ${token}`);
		}
	});
});

describe('Sprint 2 Part 2: SQLite WAL, Telemetry Heartbeat & Phone-Only Express Checkout + Vouchers', () => {
	it('runs SQLite in WAL mode, enforces atomic print locks, deduplicates Stripe events, and migrates legacy JSON', () => {
		const { createStore } = require('../db');
		assert.equal(store.getJournalMode(), 'wal');

		const migRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-mig-'));
		const legacyJson = path.join(migRoot, 'print_codes.json');
		const migDb = path.join(migRoot, 'inkdrop.sqlite');
		fs.writeFileSync(legacyJson, JSON.stringify({
			'112233': {
				filename: 'legacy.pdf',
				originalName: 'legacy.pdf',
				numPages: 2,
				createdAt: Date.now(),
				paid: false,
				printed: false,
			},
		}), 'utf8');

		const s = createStore({ dbPath: migDb, legacyJsonPath: legacyJson });
		try {
			assert.equal(s.getJournalMode(), 'wal');
			const job = s.readAllJobs()['112233'];
			assert.ok(job);
			assert.equal(job.numPages, 2);

			// Atomic print lock prevents concurrent double-printing
			assert.equal(s.acquirePrintLock('112233'), true);
			assert.equal(s.acquirePrintLock('112233'), false);
			s.releasePrintLock('112233');
			assert.equal(s.acquirePrintLock('112233'), true);

			// Idempotent Stripe webhook event ledger
			assert.equal(s.recordStripeEventIfNew('evt_test_001', 'payment_intent.succeeded', '112233', 'pi_1'), true);
			assert.equal(s.recordStripeEventIfNew('evt_test_001', 'payment_intent.succeeded', '112233', 'pi_1'), false);
			assert.equal(s.hasStripeEvent('evt_test_001'), true);

			// Zero-PII deletion audit summary
			s.recordDeletionAuditRow('printed', { filePresent: true });
			const summary = s.getDeletionAuditSummary();
			assert.equal(summary.total, 1);
			assert.equal(summary.byReason.printed, 1);
		} finally {
			s.close();
			fs.rmSync(migRoot, { recursive: true, force: true });
		}
	});

	it('parses IPP marker-levels in printer.js, detects supply/jam/disk alerts, and signs/debounces heartbeat webhooks', async () => {
		const http = require('node:http');
		const crypto = require('node:crypto');
		const { checkPrinterReady, encodeAttr, TAG_ENUM, TAG_BOOLEAN, TAG_KEYWORD, TAG_INTEGER, TAG_MIME_MEDIA_TYPE } = require('../printer');
		const { collectTelemetry, signTelemetryPayload, createHeartbeatDispatcher } = require('../telemetry');

		// 1. Mock IPP server returning low toner (8%)
		const mockIpp = http.createServer((req, res) => {
			req.resume();
			req.on('end', () => {
				const reply = Buffer.concat([
					Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]),
					Buffer.from([0x01]),
					Buffer.from([0x04]),
					encodeAttr(TAG_ENUM, 'printer-state', 3),
					encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
					encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'toner-low-warning'),
					encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format-supported', 'application/pdf'),
					encodeAttr(0x42, 'marker-names', 'Black Toner'),
					encodeAttr(TAG_INTEGER, 'marker-levels', 8),
					encodeAttr(TAG_INTEGER, 'marker-low-levels', 15),
					Buffer.from([0x03]),
				]);
				res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
				res.end(reply);
			});
		});
		await new Promise((resolve) => mockIpp.listen(0, '127.0.0.1', resolve));

		// 2. Mock webhook receiver verifying HMAC signature
		const webhookHits = [];
		const secret = 'test-heartbeat-secret-123';
		const mockWebhook = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => {
				const raw = Buffer.concat(chunks).toString('utf8');
				webhookHits.push({
					sig: req.headers['x-inkdrop-signature-256'],
					raw,
					body: JSON.parse(raw),
				});
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end('{"ok":true}');
			});
		});
		await new Promise((resolve) => mockWebhook.listen(0, '127.0.0.1', resolve));

		try {
			const ippPort = mockIpp.address().port;
			const status = await checkPrinterReady({
				mode: 'ipp',
				ip: '127.0.0.1',
				port: ippPort,
				uri: `ipp://127.0.0.1:${ippPort}/ipp/print`,
			});
			assert.equal(status.ready, true);
			assert.equal(status.minMarkerLevel, 8);
			assert.equal(status.markers[0].name, 'Black Toner');

			const snap = await collectTelemetry({
				checkPrinterReadyFn: async () => status,
				lowTonerPct: 15,
				lowDiskPct: 99,
			});
			assert.equal(snap.status, 'degraded');
			assert.ok(snap.alerts.some((a) => a.code === 'low_toner'));

			// HMAC signature helper check
			const expectedSig = 'sha256=' + crypto.createHmac('sha256', secret).update('{"a":1}').digest('hex');
			assert.equal(signTelemetryPayload('{"a":1}', secret), expectedSig);

			// Dispatcher debouncing & state-transition override
			const dispatcher = createHeartbeatDispatcher({
				webhookUrl: `http://127.0.0.1:${mockWebhook.address().port}/hook`,
				webhookSecret: secret,
				debounceMs: 60 * 60 * 1000,
			});

			const first = await dispatcher.dispatch(snap, { nowMs: 1000 });
			assert.equal(first.sent, true);
			assert.equal(webhookHits.length, 1);
			assert.equal(webhookHits[0].sig, signTelemetryPayload(webhookHits[0].raw, secret));

			// Identical state within debounce window -> skipped
			const second = await dispatcher.dispatch(snap, { nowMs: 2000 });
			assert.equal(second.sent, false);
			assert.equal(second.reason, 'debounced');
			assert.equal(webhookHits.length, 1);

			// State transition (jam occurs) -> fires immediately despite debounce window
			const jamSnap = await collectTelemetry({
				checkPrinterReadyFn: async () => ({ ...status, ready: false, fatalReasons: ['media-jam'], reasons: ['media-jam'] }),
				lowTonerPct: 15,
				lowDiskPct: 1,
			});
			const third = await dispatcher.dispatch(jamSnap, { nowMs: 3000 });
			assert.equal(third.sent, true);
			assert.equal(webhookHits.length, 2);
			assert.ok(webhookHits[1].body.alerts.some((a) => a.code === 'printer_jam'));

			// GET /telemetry endpoint
			const tRes = await fetch(`${baseUrl}/telemetry`);
			assert.ok([200, 503].includes(tRes.status));
			const tBody = await tRes.json();
			assert.equal(typeof tBody.uptimeSec, 'number');
			assert.ok(Array.isArray(tBody.alerts));
		} finally {
			await new Promise((resolve) => mockIpp.close(resolve));
			await new Promise((resolve) => mockWebhook.close(resolve));
		}
	});

	it('supports Phone-Only Express Checkout with single-use promo vouchers (pre-tax GST math, 100% free print, 409 reuse)', async () => {
		// 1. Voucher parser
		const parsed = parsePromoVouchers('FREE100:100%,HALF50:50%,SAVE100:100,BAD:0%');
		assert.deepEqual(parsed.get('FREE100'), { code: 'FREE100', type: 'percent', value: 100 });
		assert.deepEqual(parsed.get('HALF50'), { code: 'HALF50', type: 'percent', value: 50 });
		assert.deepEqual(parsed.get('SAVE100'), { code: 'SAVE100', type: 'fixed', value: 100 });
		assert.equal(parsed.has('BAD'), false);

		// 2. /config advertises vouchersEnabled
		const cfgRes = await fetch(`${baseUrl}/config`);
		const cfgBody = await cfgRes.json();
		assert.equal(cfgBody.vouchersEnabled, true);

		// 3. Validate 50% promo voucher pre-tax + GST math (1 pg B&W = 109c -> 50% off = 55c discount -> 54c subtotal -> 3c GST -> 57c total)
		const valHalf = await fetch(`${baseUrl}/voucher/validate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ voucherCode: 'half50', numPages: 1, copies: 1, isColor: false, paperSize: 'letter', isDuplex: false }),
		});
		assert.equal(valHalf.status, 200);
		const halfBody = await valHalf.json();
		assert.equal(halfBody.valid, true);
		assert.equal(halfBody.voucherCode, 'HALF50');
		assert.equal(halfBody.rawSubtotalCents, 109);
		assert.equal(halfBody.discountCents, 55);
		assert.equal(halfBody.subtotalCents, 54);
		assert.equal(halfBody.taxCents, 3);
		assert.equal(halfBody.totalCents, 57);

		// 4. Invalid voucher returns 404
		const valMiss = await fetch(`${baseUrl}/voucher/validate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ voucherCode: 'NOPE999', numPages: 1 }),
		});
		assert.equal(valMiss.status, 404);

		// 5. End-to-end 100% free voucher print from phone without Stripe charge
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		const pdfBytes = Buffer.from(await doc.save());

		const form = new FormData();
		form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'express.pdf');
		const upRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(upRes.status, 200);
		const { printCode } = await upRes.json();

		const piRes = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode, copies: 1, isColor: false, paperSize: 'letter', isDuplex: false, voucherCode: 'FREE100' }),
		});
		assert.equal(piRes.status, 200);
		const piBody = await piRes.json();
		assert.equal(piBody.freeVoucher, true);
		assert.equal(piBody.totalCents, 0);
		assert.match(piBody.paymentIntentId, /^pi_voucher_/);

		const printRes = await fetch(`${baseUrl}/print`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode, paymentIntentId: piBody.paymentIntentId, copies: 1, isColor: false, paperSize: 'letter', isDuplex: false }),
		});
		assert.equal(printRes.status, 200);
		const printBody = await printRes.json();
		assert.ok(printBody.receiptUrl && printBody.receiptUrl.startsWith('/receipt/'));

		// 6. Single-use voucher cannot be reused (returns 409)
		const reuseRes = await fetch(`${baseUrl}/voucher/validate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ voucherCode: 'FREE100', numPages: 1 }),
		});
		assert.equal(reuseRes.status, 409);

		// 7. Express Checkout DOM hooks exist in index.html
		const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
		for (const id of ['express-checkout', 'exp-copies', 'exp-voucher-input', 'exp-pay-print-btn', 'exp-receipt-link']) {
			assert.match(indexHtml, new RegExp(`id=["']${id}["']`));
		}
	});
});

describe('True-to-Paper Mobile Print Preview & Tier 1 Print-Edit Controls', () => {
	it('parses page ranges accurately and rejects out-of-range or malformed tokens', () => {
		const { parsePageRange } = require('../preview');
		assert.deepEqual(parsePageRange('All', 4), { valid: true, normalized: 'all', pages: [1, 2, 3, 4], pageCount: 4 });
		assert.deepEqual(parsePageRange('1-2, 4, 2', 5), { valid: true, normalized: '1,2,4', pages: [1, 2, 4], pageCount: 3 });
		assert.equal(parsePageRange('1-6', 4).valid, false);
		assert.equal(parsePageRange('3-2', 4).valid, false);
		assert.equal(parsePageRange('abc', 4).valid, false);
	});

	it('subsets pages and applies 90-degree rotation via applyTier1EditsToPdf', async () => {
		const { applyTier1EditsToPdf } = require('../preview');
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		const bytes = Buffer.from(await doc.save());

		const edited = await applyTier1EditsToPdf(bytes, { pageRange: '1,3', rotationDeg: 90 });
		assert.equal(edited.pageCount, 2);
		assert.deepEqual(edited.selectedPages, [1, 3]);
		const outDoc = await PDFDocument.load(edited.buffer);
		assert.equal(outDoc.getPageCount(), 2);
		assert.equal(outDoc.getPage(0).getRotation().angle, 90);
	});

	it('auth-scopes GET /preview/:code/:page with constant-time previewToken, no-store cache, and recalculates price for pageRange', async () => {
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		const pdfBytes = Buffer.from(await doc.save());

		const form = new FormData();
		form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'preview-test.pdf');
		const upRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
		assert.equal(upRes.status, 200);
		const { printCode, previewToken } = await upRes.json();
		assert.ok(previewToken && previewToken.length === 32);

		// Missing token -> 403
		const noTok = await fetch(`${baseUrl}/preview/${printCode}/1`);
		assert.equal(noTok.status, 403);

		// Wrong token -> 403
		const badTok = await fetch(`${baseUrl}/preview/${printCode}/1?token=00000000000000000000000000000000`);
		assert.equal(badTok.status, 403);

		// Out-of-range page -> 400
		const badPage = await fetch(`${baseUrl}/preview/${printCode}/9?token=${previewToken}`);
		assert.equal(badPage.status, 400);

		// Valid token -> 200 image/png with strict no-store cache header
		const okPrev = await fetch(`${baseUrl}/preview/${printCode}/1?token=${previewToken}&rot=90&fit=fit&orient=portrait&paper=letter`);
		assert.equal(okPrev.status, 200);
		assert.match(okPrev.headers.get('content-type') || '', /image\/png/i);
		assert.match(okPrev.headers.get('cache-control') || '', /no-store/i);
		assert.equal(okPrev.headers.get('x-content-type-options'), 'nosniff');
		const pngBuf = Buffer.from(await okPrev.arrayBuffer());
		assert.ok(pngBuf.length > 100);

		// Page range pricing recalculation: 1 page B&W = 109c + 5c GST = 114c (vs 3 pages = 159c + 8c GST = 167c)
		const piRes = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				printCode,
				copies: 1,
				isColor: false,
				paperSize: 'letter',
				isDuplex: true,
				pageRange: '2',
				rotationDeg: 90,
				fitMode: 'fill',
				orientation: 'portrait',
				previewConfirmed: true,
			}),
		});
		assert.equal(piRes.status, 200);
		const piBody = await piRes.json();
		assert.equal(piBody.subtotalCents, 109);
		assert.equal(piBody.taxCents, 5);
		assert.equal(piBody.totalCents, 114);

		// DOM hooks exist in index.html
		const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
		for (const id of ['paper-sheet', 'paper-preview-img', 'duplex-badge', 'prev-page-btn', 'next-page-btn', 'rotate-left-btn', 'rotate-right-btn', 'exp-fit-mode', 'exp-orientation', 'crop-warning', 'exp-page-range', 'exp-preview-confirm']) {
			assert.match(indexHtml, new RegExp(`id=["']${id}["']`));
		}
	});
});

describe('Walk-Up UX Fixes, Off-Hours Recovery & QR Capacity', () => {
	it('removes internal /placard.html link from index.html, persists active job in sessionStorage, and meets WCAG AA contrast', () => {
		const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
		const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
		const trustStart = indexHtml.indexOf('id="trust-copy"');
		assert.ok(trustStart !== -1, 'trust-copy section missing');
		const trustSection = indexHtml.slice(trustStart, indexHtml.indexOf('</p>', trustStart));
		assert.equal(trustSection.includes('/placard.html'), false, 'internal /placard.html link leaked into #trust-copy');
		assert.match(indexHtml, /ACTIVE_JOB_STORAGE_KEY\s*=\s*'inkdrop_active_job'/);
		assert.match(indexHtml, /sessionStorage\.setItem/);
		assert.match(indexHtml, /sessionStorage\.removeItem/);
		assert.match(stylesCss, /\.brand-subtitle\s*\{[\s\S]*?color:\s*#c2410c;/);
		assert.match(stylesCss, /\.hint-muted\s*\{[\s\S]*?color:\s*var\(--gray-600\);/);
	});

	it('fails closed on kiosk.html printer status network errors and maps raw IPP reasons to plain English', () => {
		const kioskHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'kiosk.html'), 'utf8');
		assert.match(kioskHtml, /Status unavailable — retrying automatically/);
		assert.match(kioskHtml, /catch\s*\(_\)\s*\{\s*\n?\s*printerAvailable\s*=\s*false;/);
		assert.match(kioskHtml, /function humanizePrinterReason\(/);
		assert.match(kioskHtml, /Paper jam — please alert staff/);
		assert.match(kioskHtml, /Out of paper — waiting for refill/);
	});

	it('encodes URLs beyond Version 4 (78 bytes) in placard.html inline QR generator (Versions 1-6, EC-L)', () => {
		const placardHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'placard.html'), 'utf8');
		const scriptMatch = placardHtml.match(/<script>([\s\S]*?)<\/script>/);
		assert.ok(scriptMatch, 'placard inline script missing');
		const qrMatch = scriptMatch[1].match(/(const QR = \(\(\) => \{[\s\S]*?\}\)\(\);)/);
		assert.ok(qrMatch, 'QR IIFE missing from placard.html');
		const QR = new Function(`${qrMatch[1]}; return QR;`)();
		const longUrl = 'https://kiosk.inkdrop.ca/?venue=fort-simpson-nahanni-visitor-centre&source=lobby-table-tent&campaign=pilot-2026-q1&ref=01';
		assert.ok(longUrl.length > 78 && longUrl.length <= 134, `unexpected test URL length: ${longUrl.length}`);
		const svg = QR.renderSvg(longUrl);
		const vb = svg && svg.match(/viewBox="0 0 (\d+) \1"/);
		assert.ok(vb && Number(vb[1]) >= 45, `expected Version 6 QR SVG (>=45), got ${vb ? vb[0] : 'null'}`);
	});
});

describe('PR #9/#10 QA Blocker Fixes', () => {
	it('persists tier1Edits on post-Stripe re-read, uses edited.pageCount for receipt/metrics/duplex, and prunes previewLimiter (15m window)', () => {
		const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
		const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8');
		assert.match(serverSrc, /latestCodes\[rawCode\]\.tier1Edits\s*=\s*tier1Edits;/);
		assert.match(serverSrc, /let printedPageCount = Number\(job\.numPages\) \|\| 1;/);
		assert.match(serverSrc, /printedPageCount = edited\.pageCount;/);
		assert.match(serverSrc, /if \(printedPageCount <= 1 && printOptions\.duplex !== 'None'\)/);
		assert.match(serverSrc, /numPages:\s*printedPageCount,/);
		assert.match(serverSrc, /const PREVIEW_RATE_WINDOW_MS = 15 \* 60 \* 1000;/);
		assert.match(serverSrc, /previewLimiter\.prune\(\);/);
		const altMatches = dbSrc.match(/ALTER TABLE jobs ADD COLUMN preview_token TEXT/g) || [];
		assert.equal(altMatches.length, 1, 'duplicate ALTER TABLE preview_token found in db.js');
		const tierMatches = dbSrc.match(/ALTER TABLE jobs ADD COLUMN tier1_edits_json TEXT/g) || [];
		assert.equal(tierMatches.length, 1, 'duplicate ALTER TABLE tier1_edits_json found in db.js');
	});

	it('upgrades kiosk.html inline receipt QR encoder to Versions 1-6 (134 bytes EC-L)', () => {
		const kioskHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'kiosk.html'), 'utf8');
		const qrMatch = kioskHtml.match(/(const QR = \(\(\) => \{[\s\S]*?\}\)\(\);)/);
		assert.ok(qrMatch, 'QR IIFE missing from kiosk.html');
		const QR = new Function(`${qrMatch[1]}; return QR;`)();
		const longReceiptUrl = 'https://kiosk.inkdrop.ca/receipt/PI_3QXYZ1234567890ABCDEFGH?venue=fort-simpson-nahanni-visitor-centre&ref=01';
		assert.ok(longReceiptUrl.length > 78 && longReceiptUrl.length <= 134);
		const svg = QR.renderSvg(longReceiptUrl);
		const vb = svg && svg.match(/viewBox="0 0 (\d+) \1"/);
		assert.ok(vb && Number(vb[1]) >= 45, `expected Version 6 QR SVG (>=45), got ${vb ? vb[0] : 'null'}`);
	});
});

describe('PR #16: wave-pr12-peer-review hardening regressions', () => {
	it('auto-waives 1-49c CAD remainder in calculateAmountCents so /voucher/validate matches checkout', () => {
		const res = calculateAmountCents({
			numPages: 1,
			copies: 1,
			isColor: false,
			paperSize: 'letter',
			isDuplex: false,
			voucher: { code: 'ALMOSTFREE', type: 'fixed', value: 80 },
		});
		// 109c - 80c = 29c + 1c GST = 30c (< 50c Stripe floor) -> waived to 0c
		assert.equal(res.rawSubtotalCents, 109);
		assert.equal(res.discountCents, 80);
		assert.equal(res.remainderWaivedCents, 30);
		assert.equal(res.totalCents, 0);
		assert.equal(res.freeVoucher, true);
	});

	it('renders Original Subtotal, Promo code, and waived remainder on receipt HTML', async () => {
		recordReceipt({
			ref: 'PRM001',
			numPages: 1,
			copies: 1,
			isColor: false,
			paperSize: 'letter',
			isDuplex: false,
			rawSubtotalCents: 109,
			discountCents: 80,
			remainderWaivedCents: 30,
			voucherCode: 'ALMOSTFREE',
			subtotalCents: 0,
			taxCents: 0,
			totalCents: 0,
			taxLabel: 'GST',
			taxRateBps: 500,
			taxInclusive: false,
			currency: 'cad',
		});
		const htmlRes = await fetch(`${baseUrl}/receipt/PRM001`);
		assert.equal(htmlRes.status, 200);
		const html = await htmlRes.text();
		assert.match(html, /Original Subtotal/);
		assert.match(html, /ALMOSTFREE/);
		assert.match(html, /receipt-discount/);
		assert.match(html, /&lt;\$0\.50 waived/);
	});

	it('sweeps crash-orphaned files older than 15m from secure_prints/.tmp', () => {
		const stagingDir = path.join(process.env.INKDROP_UPLOADS_DIR, '.tmp');
		fs.mkdirSync(stagingDir, { recursive: true });
		const staleTmp = path.join(stagingDir, 'orphan-upload.tmp');
		fs.writeFileSync(staleTmp, 'partial bytes');
		const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000);
		fs.utimesSync(staleTmp, twentyMinAgo, twentyMinAgo);

		cleanupExpiredJobs();

		assert.equal(fs.existsSync(staleTmp), false);
		const rawAudit = fs.readFileSync(process.env.INKDROP_AUDIT_LOG, 'utf8');
		assert.match(rawAudit, /"reason":"staging_orphan_sweep"/);
	});

	it('releases single-use voucher reservations cleanly in SQLite', () => {
		assert.equal(store.redeemVoucher('RSVTEST1', { discountCents: 50, paymentReference: 'rsv_abc' }), true);
		assert.equal(store.isVoucherRedeemed('RSVTEST1'), true);
		// Wrong reservation ref must not delete someone else's redemption
		assert.equal(store.releaseVoucherReservation('RSVTEST1', 'rsv_wrong'), false);
		assert.equal(store.isVoucherRedeemed('RSVTEST1'), true);
		// Matching reservation ref releases cleanly
		assert.equal(store.releaseVoucherReservation('RSVTEST1', 'rsv_abc'), true);
		assert.equal(store.isVoucherRedeemed('RSVTEST1'), false);
	});

	it('enforces ADMIN_API_KEY on /metrics/pilot when configured', async () => {
		const savedKey = process.env.ADMIN_API_KEY;
		process.env.ADMIN_API_KEY = 'secret-admin-key-test';
		try {
			const unauth = await fetch(`${baseUrl}/metrics/pilot`);
			assert.equal(unauth.status, 401);
			const bad = await fetch(`${baseUrl}/metrics/pilot`, {
				headers: { Authorization: 'Bearer wrong-key' },
			});
			assert.equal(bad.status, 401);
			const ok = await fetch(`${baseUrl}/metrics/pilot`, {
				headers: { Authorization: 'Bearer secret-admin-key-test' },
			});
			assert.equal(ok.status, 200);
		} finally {
			if (savedKey === undefined) delete process.env.ADMIN_API_KEY;
			else process.env.ADMIN_API_KEY = savedKey;
		}
	});

	it('maps printOptions (IPP + string booleans), redacts reserved vouchers, and exposes tax metadata', async () => {
		const savedKey = process.env.ADMIN_API_KEY;
		process.env.ADMIN_API_KEY = 'p2-verify-secret';
		store.upsertJob('919101', {
			filename: 'opt-919101.pdf',
			originalName: 'ipp.pdf',
			numPages: 4,
			createdAt: Date.now(),
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentReference: 'OPT101',
			printOptions: { copies: 2, color: 'color', duplex: 'DuplexNoTumble', paperSize: 'Legal' },
		});
		store.upsertJob('919102', {
			filename: 'opt-919102.pdf',
			originalName: 'strbool.pdf',
			numPages: 2,
			createdAt: Date.now(),
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentReference: 'OPT102',
			printOptions: { copies: '1', isColor: 'false', isDuplex: 'false', paperSize: 'letter' },
		});
		store.redeemVoucher('RSVTEST1', { discountCents: 100, paymentReference: 'rsv_1700000000_919101' });

		try {
			const res = await fetch(`${baseUrl}/admin/jobs`, {
				headers: { 'x-admin-api-key': 'p2-verify-secret' },
			});
			assert.equal(res.status, 200);
			const body = await res.json();

			const raw = JSON.stringify(body);
			assert.equal(raw.includes('919101'), false, 'raw print_code inside rsv_ ref must be redacted');
			assert.equal(raw.includes('rsv_1700000000'), false);

			const j1 = body.activeJobs.find((j) => j.paymentReference === 'OPT101');
			assert.ok(j1);
			assert.equal(j1.isColor, true);
			assert.equal(j1.isDuplex, true);
			assert.equal(j1.paperSize, 'legal');
			assert.equal(j1.copies, 2);

			const j2 = body.activeJobs.find((j) => j.paymentReference === 'OPT102');
			assert.ok(j2);
			assert.equal(j2.isColor, false);
			assert.equal(j2.isDuplex, false);
			assert.equal(j2.paperSize, 'letter');

			const rsv = body.vouchers.redeemed.find((v) => v.code === 'RSVTEST1');
			assert.ok(rsv);
			assert.equal(rsv.reserved, true);
			assert.equal(rsv.status, 'reserved');
			assert.equal(rsv.paymentReference, null);
			assert.ok(body.vouchers.reservedCount >= 1);

			const metricsRes = await fetch(`${baseUrl}/metrics/pilot`, {
				headers: { 'x-admin-api-key': 'p2-verify-secret' },
			});
			assert.equal(metricsRes.status, 200);
			const metrics = await metricsRes.json();
			assert.equal(typeof metrics.taxLabel, 'string');
			assert.equal(typeof metrics.taxInclusive, 'boolean');
		} finally {
			store.releaseVoucherReservation('RSVTEST1', 'rsv_1700000000_919101');
			const all = store.readAllJobs();
			delete all['919101'];
			delete all['919102'];
			store.writeAllJobs(all);
			if (savedKey === undefined) delete process.env.ADMIN_API_KEY;
			else process.env.ADMIN_API_KEY = savedKey;
		}
	});

	it('re-checks store.isPrintLocked() after Stripe retrieve() before canceling pre-auth', async () => {
		let cancelCalled = false;
		store.upsertJob('919103', {
			filename: 'race-919103.pdf',
			originalName: 'race.pdf',
			numPages: 1,
			createdAt: Date.now(),
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentIntentId: 'pi_live_race_VOD999',
			paymentReference: 'VOD999',
		});
		const racingStripe = {
			paymentIntents: {
				retrieve: async (id) => {
					// Simulate /print acquiring the print lock while retrieve() is in flight
					store.acquirePrintLock('919103');
					return { id, status: 'requires_capture' };
				},
				cancel: async () => {
					cancelCalled = true;
					return { status: 'canceled' };
				},
			},
		};
		try {
			const res = await voidPreAuthByRef('VOD999', { stripeClient: racingStripe });
			assert.equal(res.status, 409);
			assert.equal(cancelCalled, false);
		} finally {
			store.releasePrintLock('919103');
			const all = store.readAllJobs();
			delete all['919103'];
			store.writeAllJobs(all);
		}
	});
});


describe('Admin Ops Dashboard backend endpoints', () => {
	it('lists redeemed vouchers from SQLite without PII via store.listRedeemedVouchers()', () => {
		store.redeemVoucher('ADM100', { discountCents: 109, paymentReference: 'ADM001' });
		const rows = store.listRedeemedVouchers();
		const found = rows.find((r) => r.code === 'ADM100');
		assert.ok(found);
		assert.equal(found.discountCents, 109);
		assert.equal(found.paymentReference, 'ADM001');
		assert.equal(typeof found.redeemedAt, 'number');
		store.releaseVoucherReservation('ADM100', 'ADM001');
	});

	it('enforces auth + no-store on GET /admin/jobs and strips all PII fields', async () => {
		const savedKey = process.env.ADMIN_API_KEY;
		const savedVouchers = process.env.PROMO_VOUCHERS;
		process.env.ADMIN_API_KEY = 'admin-jobs-secret';
		process.env.PROMO_VOUCHERS = 'ADMCHECK:50,ADM200:100%';
		store.upsertJob('774411', {
			filename: 'secret-774411.pdf',
			originalName: 'John_TaxReturn_2026_SIN.pdf',
			numPages: 3,
			isImage: false,
			createdAt: Date.now() - 5 * 60 * 1000,
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentIntentId: 'pi_live_999999ADM991',
			paymentReference: 'ADM991',
			previewToken: 'super-secret-preview-token',
			voucherCode: 'ADMCHECK',
		});
		store.redeemVoucher('ADMCHECK', { discountCents: 50, paymentReference: 'ADM991' });

		try {
			const unauth = await fetch(`${baseUrl}/admin/jobs`);
			assert.equal(unauth.status, 401);
			assert.equal(unauth.headers.get('cache-control'), 'no-store');

			const ok = await fetch(`${baseUrl}/admin/jobs`, {
				headers: { 'x-admin-api-key': 'admin-jobs-secret' },
			});
			assert.equal(ok.status, 200);
			assert.equal(ok.headers.get('cache-control'), 'no-store');
			const body = await ok.json();

			const rawJson = JSON.stringify(body);
			assert.equal(rawJson.includes('John_TaxReturn_2026_SIN.pdf'), false);
			assert.equal(rawJson.includes('secret-774411.pdf'), false);
			assert.equal(rawJson.includes('super-secret-preview-token'), false);
			assert.equal(rawJson.includes('774411'), false);

			const active = body.activeJobs.find((j) => j.paymentReference === 'ADM991');
			assert.ok(active);
			assert.equal(active.canVoidPreAuth, true);
			assert.equal(active.numPages, 3);
			assert.equal(active.originalName, undefined);
			assert.equal(active.filename, undefined);
			assert.equal(active.previewToken, undefined);

			assert.ok(Array.isArray(body.recentReceipts));
			assert.equal(body.vouchers.configuredCount, 2);
			assert.ok(body.vouchers.redeemedCount >= 1);
			assert.ok(body.vouchers.totalDiscountCents >= 50);
		} finally {
			store.releaseVoucherReservation('ADMCHECK', 'ADM991');
			const all = store.readAllJobs();
			delete all['774411'];
			store.writeAllJobs(all);
			if (savedKey === undefined) delete process.env.ADMIN_API_KEY;
			else process.env.ADMIN_API_KEY = savedKey;
			if (savedVouchers === undefined) delete process.env.PROMO_VOUCHERS;
			else process.env.PROMO_VOUCHERS = savedVouchers;
		}
	});

	it('voids only unprinted, unlocked requires_capture live pre-auths and releases voucher reservations', async () => {
		let canceledId = null;
		const fakeStripe = {
			paymentIntents: {
				retrieve: async (id) => ({ id, status: 'requires_capture' }),
				cancel: async (id) => { canceledId = id; return { id, status: 'canceled' }; },
			},
		};

		// 1. Happy path: unprinted, unlocked requires_capture job with voucher reservation
		store.upsertJob('882211', {
			filename: 'preauth-882211.pdf',
			originalName: 'doc.pdf',
			numPages: 2,
			createdAt: Date.now() - 10 * 60 * 1000,
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentIntentId: 'pi_live_test_VOD101',
			paymentReference: 'VOD101',
			voucherCode: 'VODVCH',
			voucherReservationRef: 'rsv_vod101',
		});
		store.redeemVoucher('VODVCH', { discountCents: 50, paymentReference: 'rsv_vod101' });

		const res = await voidPreAuthByRef('VOD101', { stripeClient: fakeStripe });
		assert.equal(res.status, 200);
		assert.equal(res.body.voided, true);
		assert.equal(res.body.voucherReleased, true);
		assert.equal(canceledId, 'pi_live_test_VOD101');
		assert.equal(store.isVoucherRedeemed('VODVCH'), false);
		const updated = store.readAllJobs()['882211'];
		assert.equal(Boolean(updated.paymentAuthorized), false);
		assert.equal(updated.lastPaymentEvent, 'preauth_admin_voided');

		// 2. Guard: already-printed job -> 409
		store.upsertJob('882212', {
			filename: 'printed-882212.pdf',
			originalName: 'doc2.pdf',
			numPages: 1,
			createdAt: Date.now(),
			paid: true,
			paymentAuthorized: false,
			printed: true,
			paymentIntentId: 'pi_live_test_VOD102',
			paymentReference: 'VOD102',
		});
		const printedRes = await voidPreAuthByRef('VOD102', { stripeClient: fakeStripe });
		assert.equal(printedRes.status, 409);

		// 3. Guard: locked job -> 409
		store.upsertJob('882213', {
			filename: 'locked-882213.pdf',
			originalName: 'doc3.pdf',
			numPages: 1,
			createdAt: Date.now(),
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentIntentId: 'pi_live_test_VOD103',
			paymentReference: 'VOD103',
		});
		store.acquirePrintLock('882213');
		const lockedRes = await voidPreAuthByRef('VOD103', { stripeClient: fakeStripe });
		assert.equal(lockedRes.status, 409);
		store.releasePrintLock('882213');

		// 4. Guard: mock PaymentIntent -> 400
		store.upsertJob('882214', {
			filename: 'mock-882214.pdf',
			originalName: 'doc4.pdf',
			numPages: 1,
			createdAt: Date.now(),
			paid: false,
			paymentAuthorized: true,
			printed: false,
			paymentIntentId: 'pi_mock_VOD104',
			paymentReference: 'VOD104',
		});
		const mockRes = await voidPreAuthByRef('VOD104', { stripeClient: fakeStripe });
		assert.equal(mockRes.status, 400);

		// Cleanup
		const all = store.readAllJobs();
		delete all['882211'];
		delete all['882212'];
		delete all['882213'];
		delete all['882214'];
		store.writeAllJobs(all);
	});

	it('gates POST /admin/sweep-preauths with auth and skips cleanly in MOCK_PAYMENTS mode', async () => {
		const savedKey = process.env.ADMIN_API_KEY;
		process.env.ADMIN_API_KEY = 'sweep-secret';
		try {
			const unauth = await fetch(`${baseUrl}/admin/sweep-preauths`, { method: 'POST' });
			assert.equal(unauth.status, 401);

			const ok = await fetch(`${baseUrl}/admin/sweep-preauths`, {
				method: 'POST',
				headers: { Authorization: 'Bearer sweep-secret' },
			});
			assert.equal(ok.status, 200);
			assert.equal(ok.headers.get('cache-control'), 'no-store');
			const data = await ok.json();
			assert.equal(data.voided, 0);
			assert.equal(data.skipped, true);
		} finally {
			if (savedKey === undefined) delete process.env.ADMIN_API_KEY;
			else process.env.ADMIN_API_KEY = savedKey;
		}
	});

	it('serves PR #11 session cleanup, capability clamping, and 1–49¢ waiver copy across index.html and kiosk.html', async () => {
		const fs = await import('node:fs');
		const vm = await import('node:vm');
		const indexHtml = fs.readFileSync('public/index.html', 'utf8');
		const kioskHtml = fs.readFileSync('public/kiosk.html', 'utf8');

		for (const [name, html] of [['index.html', indexHtml], ['kiosk.html', kioskHtml]]) {
			const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
			assert.ok(scripts.length > 0, `${name} should contain inline script`);
			for (const match of scripts) {
				const code = match[1].trim();
				if (code) new vm.Script(code, { filename: name });
			}
			assert.match(html, /data\.capabilities/);
			assert.match(html, /applyPrinterCapabilities\(/);
		}

		assert.match(indexHtml, /clearActiveJobSession\(\)/);
		assert.match(indexHtml, /preferredOptions/);
		assert.match(indexHtml, /humanizePrinterReason\(/);
		assert.match(indexHtml, /remainderWaivedCents/);
		assert.match(indexHtml, /waived/);
	});
});

describe('Wave 1 Print Controls backend (contract v2)', () => {
	it('validates pageRotations strictly and bounds Stripe idempotencyKey to <=255 chars', () => {
		const { validatePageRotations, buildStripeIdempotencyKey } = require('../server');
		assert.deepEqual(validatePageRotations(undefined, 5), { valid: true, normalized: {} });
		assert.deepEqual(validatePageRotations({ '1': 90, '3': 0, '5': 270 }, 5), {
			valid: true,
			normalized: { '1': 90, '5': 270 },
		});
		assert.equal(validatePageRotations([90], 5).valid, false);
		assert.equal(validatePageRotations({ '6': 90 }, 5).valid, false);
		assert.equal(validatePageRotations({ '1': 45 }, 5).valid, false);
		assert.equal(validatePageRotations(JSON.parse('{"__proto__":90}'), 5).valid, false);

		const bigRot = {};
		for (let i = 1; i <= 100; i += 1) bigRot[String(i)] = 90;
		const key = buildStripeIdempotencyKey({
			code: '123456',
			copies: 2,
			isColor: true,
			paperSize: 'legal',
			isDuplex: true,
			duplexEdge: 'short_edge',
			totalCents: 999,
			piAttempt: 1,
			tier1Edits: { pageRange: '1-100', pageRotations: bigRot, scaleMode: 'actual_size', orientation: 'landscape' },
		});
		assert.ok(key.length <= 255, `idempotencyKey too long: ${key.length}`);
	});

	it('enforces 403 PREVIEW_TOKEN_INVALID, 409 JOB_PAID_OR_PRINTING, replace, and instant purge', async () => {
		const { PDFDocument } = require('pdf-lib');
		const doc = await PDFDocument.create();
		doc.addPage([612, 792]);
		doc.addPage([612, 792]);
		const pdfBytes = await doc.save();

		const fd = new FormData();
		fd.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'wave1.pdf');
		const upRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: fd });
		assert.equal(upRes.status, 200);
		const up = await upRes.json();
		assert.equal(up.encrypted, false);
		assert.equal(up.numPages, 2);

		// 403 on wrong/missing token (unlock, replace, DELETE)
		const badDel = await fetch(`${baseUrl}/job/${up.printCode}`, {
			method: 'DELETE',
			headers: { 'X-Preview-Token': 'wrong-token' },
		});
		assert.equal(badDel.status, 403);
		assert.equal((await badDel.json()).errorCode, 'PREVIEW_TOKEN_INVALID');

		const badUnlock = await fetch(`${baseUrl}/job/${up.printCode}/unlock`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ previewToken: 'wrong-token', password: 'secret' }),
		});
		assert.equal(badUnlock.status, 403);
		assert.equal((await badUnlock.json()).errorCode, 'PREVIEW_TOKEN_INVALID');

		// 400 on invalid pageRotations during checkout
		const badRot = await fetch(`${baseUrl}/create-payment-intent`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: up.printCode, copies: 1, paperSize: 'letter', pageRotations: { '99': 90 } }),
		});
		assert.equal(badRot.status, 400);

		// Replace file preserves code and updates numPages
		const doc1 = await PDFDocument.create();
		doc1.addPage([612, 792]);
		const pdf1Bytes = await doc1.save();
		const repFd = new FormData();
		repFd.append('file', new Blob([pdf1Bytes], { type: 'application/pdf' }), 'replaced.pdf');
		repFd.append('previewToken', up.previewToken);
		const repRes = await fetch(`${baseUrl}/job/${up.printCode}/replace`, {
			method: 'POST',
			headers: { 'X-Preview-Token': up.previewToken },
			body: repFd,
		});
		assert.equal(repRes.status, 200);
		const rep = await repRes.json();
		assert.equal(rep.printCode, up.printCode);
		assert.equal(rep.numPages, 1);

		// 409 when paymentAuthorized === true
		const codes = store.readAllJobs();
		codes[up.printCode].paymentAuthorized = true;
		store.writeAllJobs(codes);
		const blockedDel = await fetch(`${baseUrl}/job/${up.printCode}`, {
			method: 'DELETE',
			headers: { 'X-Preview-Token': up.previewToken },
		});
		assert.equal(blockedDel.status, 409);
		assert.equal((await blockedDel.json()).errorCode, 'JOB_PAID_OR_PRINTING');

		// Clear flag and purge cleanly
		const codes2 = store.readAllJobs();
		delete codes2[up.printCode].paymentAuthorized;
		store.writeAllJobs(codes2);
		const delRes = await fetch(`${baseUrl}/job/${up.printCode}`, {
			method: 'DELETE',
			headers: { 'X-Preview-Token': up.previewToken },
		});
		assert.equal(delRes.status, 200);
		assert.equal((await delRes.json()).purged, true);

		const afterLookup = await fetch(`${baseUrl}/get-job-details`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ printCode: up.printCode }),
		});
		assert.equal(afterLookup.status, 404);
	});

	it('accepts encrypted PDF upload, unlocks in memory via qpdf, and rate-limits repeated bad passwords', async () => {
		const fs = require('fs');
		const os = require('os');
		const path = require('path');
		const { execFileSync } = require('child_process');
		const { PDFDocument } = require('pdf-lib');

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkdrop-enc-test-'));
		const plainPath = path.join(tmpDir, 'plain.pdf');
		const encPath = path.join(tmpDir, 'enc.pdf');
		try {
			const doc = await PDFDocument.create();
			doc.addPage([612, 792]);
			fs.writeFileSync(plainPath, await doc.save());
			execFileSync('qpdf', ['--encrypt', 'testpass123', 'ownerpass', '256', '--', plainPath, encPath]);
			const encBytes = fs.readFileSync(encPath);

			const fd = new FormData();
			fd.append('file', new Blob([encBytes], { type: 'application/pdf' }), 'secret.pdf');
			const upRes = await fetch(`${baseUrl}/upload`, { method: 'POST', body: fd });
			assert.equal(upRes.status, 200);
			const up = await upRes.json();
			assert.equal(up.encrypted, true);
			assert.equal(up.numPages, 0);

			// Preview & checkout blocked while locked
			const prevLocked = await fetch(`${baseUrl}/preview/${up.printCode}/1?token=${up.previewToken}`);
			assert.equal(prevLocked.status, 422);
			assert.equal((await prevLocked.json()).errorCode, 'PDF_ENCRYPTED');

			// Wrong password returns 422 without leaking password
			const wrongRes = await fetch(`${baseUrl}/job/${up.printCode}/unlock`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ previewToken: up.previewToken, password: 'wrong-password-xyz' }),
			});
			assert.equal(wrongRes.status, 422);
			const wrongBody = await wrongRes.json();
			assert.equal(wrongBody.errorCode, 'PDF_PASSWORD_INVALID');
			assert.ok(!JSON.stringify(wrongBody).includes('wrong-password-xyz'));

			// Valid password unlocks and reveals numPages
			const okRes = await fetch(`${baseUrl}/job/${up.printCode}/unlock`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ previewToken: up.previewToken, password: 'testpass123' }),
			});
			assert.equal(okRes.status, 200);
			const okBody = await okRes.json();
			assert.equal(okBody.encrypted, false);
			assert.equal(okBody.numPages, 1);

			// Rate-limit test on a second encrypted job (5 bad attempts -> 429)
			const fd2 = new FormData();
			fd2.append('file', new Blob([encBytes], { type: 'application/pdf' }), 'secret2.pdf');
			const up2 = await (await fetch(`${baseUrl}/upload`, { method: 'POST', body: fd2 })).json();
			for (let i = 0; i < 5; i += 1) {
				const r = await fetch(`${baseUrl}/job/${up2.printCode}/unlock`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ previewToken: up2.previewToken, password: `bad-${i}` }),
				});
				assert.equal(r.status, 422);
			}
			const limited = await fetch(`${baseUrl}/job/${up2.printCode}/unlock`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ previewToken: up2.previewToken, password: 'testpass123' }),
			});
			assert.equal(limited.status, 429);
			assert.equal((await limited.json()).errorCode, 'UNLOCK_RATE_LIMITED');

			// Clean up both jobs
			await fetch(`${baseUrl}/job/${up.printCode}`, { method: 'DELETE', headers: { 'X-Preview-Token': up.previewToken } });
			await fetch(`${baseUrl}/job/${up2.printCode}`, { method: 'DELETE', headers: { 'X-Preview-Token': up2.previewToken } });
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('forwards scaleMode, orientation, and guarded duplexEdge from POST /print to mapPrintOptionsToIpp', async () => {
		const { PDFDocument } = require('pdf-lib');
		const { mapPrintOptionsToIpp } = require('../printer');

		const origLog = console.log;
		const capturedOptions = [];
		console.log = (...args) => {
			if (typeof args[0] === 'string' && args[0].includes('[Printer:simulate]') && args[args.length - 1] && typeof args[args.length - 1] === 'object') {
				capturedOptions.push(args[args.length - 1]);
			}
			origLog(...args);
		};

		try {
			const doc2 = await PDFDocument.create();
			doc2.addPage([612, 792]);
			doc2.addPage([612, 792]);
			const twoPageBytes = await doc2.save();

			const fd = new FormData();
			fd.append('file', new Blob([twoPageBytes], { type: 'application/pdf' }), 'duplex.pdf');
			const up = await (await fetch(`${baseUrl}/upload`, { method: 'POST', body: fd })).json();

			const piRes = await fetch(`${baseUrl}/create-payment-intent`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					printCode: up.printCode,
					copies: 1,
					isColor: false,
					paperSize: 'letter',
					isDuplex: true,
					duplexEdge: 'short_edge',
					scaleMode: 'actual_size',
					orientation: 'landscape',
				}),
			});
			assert.equal(piRes.status, 200);
			const pi = await piRes.json();

			const printRes = await fetch(`${baseUrl}/print`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					printCode: up.printCode,
					paymentIntentId: pi.paymentIntentId,
					scaleMode: 'actual_size',
					orientation: 'landscape',
					duplexEdge: 'short_edge',
				}),
			});
			assert.equal(printRes.status, 200);
			assert.equal(capturedOptions.length, 1);
			assert.equal(capturedOptions[0].scaleMode, 'actual_size');
			assert.equal(capturedOptions[0].orientation, 'landscape');
			assert.equal(capturedOptions[0].duplexEdge, 'short_edge');

			const ippMulti = mapPrintOptionsToIpp(capturedOptions[0]);
			assert.equal(ippMulti.printScaling, 'none');
			assert.equal(ippMulti.orientationRequested, 4);
			assert.equal(ippMulti.sides, 'two-sided-short-edge');

			// Single-page print must never force two-sided sides in mapPrintOptionsToIpp
			const doc1 = await PDFDocument.create();
			doc1.addPage([612, 792]);
			const fd1 = new FormData();
			fd1.append('file', new Blob([await doc1.save()], { type: 'application/pdf' }), 'single.pdf');
			const up1 = await (await fetch(`${baseUrl}/upload`, { method: 'POST', body: fd1 })).json();
			const pi1 = await (await fetch(`${baseUrl}/create-payment-intent`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					printCode: up1.printCode,
					copies: 1,
					isColor: false,
					paperSize: 'letter',
					isDuplex: true,
					duplexEdge: 'short_edge',
					scaleMode: 'fit',
					orientation: 'portrait',
				}),
			})).json();
			const p1Res = await fetch(`${baseUrl}/print`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ printCode: up1.printCode, paymentIntentId: pi1.paymentIntentId }),
			});
			assert.equal(p1Res.status, 200);
			assert.equal(capturedOptions.length, 2);
			assert.equal(capturedOptions[1].duplexEdge, undefined);
			const ippSingle = mapPrintOptionsToIpp(capturedOptions[1]);
			assert.equal(ippSingle.sides, 'one-sided');
			assert.equal(ippSingle.printScaling, 'fit');
			assert.equal(ippSingle.orientationRequested, 3);
		} finally {
			console.log = origLog;
		}
	});
});

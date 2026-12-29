'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
	IPP_OP_PRINT_JOB,
	IPP_OP_VALIDATE_JOB,
	IPP_OP_GET_JOB_ATTRIBUTES,
	IPP_OP_GET_PRINTER_ATTRIBUTES,
	IPP_FINISHINGS_STAPLE,
	IPP_MEDIA_TYPE_CARDSTOCK,
	IPP_JOB_STATES,
	TAG_INTEGER,
	TAG_BOOLEAN,
	TAG_ENUM,
	TAG_KEYWORD,
	TAG_MIME_MEDIA_TYPE,
	encodeAttr,
	parseIppResponse,
	mapPrintOptionsToIpp,
	buildDocumentJobAttrs,
	buildZplLabelPayload,
	getEngineConfigs,
	checkPrinterReady,
	checkEngineReady,
	validatePrintJob,
	getJobAttributes,
	sendPrintJob,
	sendEngineJob,
} = require('../printer');
const net = require('node:net');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const { cropShippingLabel, cropPhotoForSize } = require('../preview');
const { collectTelemetry } = require('../telemetry');

function buildIppReply({ versionMajor = 2, versionMinor = 0, statusCode = 0x0000, requestId = 1, groupTag = 0x04, attrs = [] }) {
	const header = Buffer.alloc(8);
	header.writeInt8(versionMajor, 0);
	header.writeInt8(versionMinor, 1);
	header.writeUInt16BE(statusCode, 2);
	header.writeInt32BE(requestId, 4);

	const parts = [header, Buffer.from([0x01])];
	if (attrs.length > 0) {
		parts.push(Buffer.from([groupTag]), ...attrs);
	}
	parts.push(Buffer.from([0x03]));
	return Buffer.concat(parts);
}

async function withMockIppServer(handler, fn) {
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const buf = Buffer.concat(chunks);
			const versionMajor = buf.length >= 1 ? buf.readInt8(0) : 2;
			const versionMinor = buf.length >= 2 ? buf.readInt8(1) : 0;
			const opId = buf.length >= 4 ? buf.readUInt16BE(2) : 0;
			const requestId = buf.length >= 8 ? buf.readInt32BE(4) : 1;
			handler({ req, res, buf, versionMajor, versionMinor, opId, requestId });
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	const cfg = {
		mode: 'ipp',
		ip: '127.0.0.1',
		port,
		uri: `ipp://127.0.0.1:${port}/ipp/print`,
		allowInsecureTls: false,
	};
	try {
		await fn(cfg, server);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

describe('Loopback IPP mock server tests (printer.js)', () => {
	it('flags substituted=true on 0x0001 and 0x0002 for Validate-Job and Print-Job', async () => {
		let nextStatus = 0x0001; // successful-ok-ignored-or-substituted-attributes
		await withMockIppServer(({ res, opId, requestId }) => {
			if (opId === IPP_OP_VALIDATE_JOB) {
				const reply = buildIppReply({
					statusCode: nextStatus,
					requestId,
					groupTag: 0x05,
					attrs: [encodeAttr(TAG_KEYWORD, 'sides', 'two-sided-long-edge')],
				});
				res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
				return res.end(reply);
			}
			if (opId === IPP_OP_PRINT_JOB) {
				const reply = buildIppReply({
					statusCode: nextStatus,
					requestId,
					groupTag: 0x02,
					attrs: [encodeAttr(TAG_INTEGER, 'job-id', 101)],
				});
				res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
				return res.end(reply);
			}
			res.writeHead(400);
			res.end();
		}, async (cfg) => {
			const val1 = await validatePrintJob({ jobName: 'sub.pdf', printOptions: { copies: 1, paperSize: 'Letter', duplex: 'DuplexNoTumble', color: 'monochrome' } }, cfg);
			assert.equal(val1.valid, true);
			assert.equal(val1.statusCode, 0x0001);
			assert.equal(val1.substituted, true);

			nextStatus = 0x0002; // successful-ok-conflicting-attributes
			const val2 = await validatePrintJob({ jobName: 'conflict.pdf', printOptions: { copies: 1, paperSize: 'Legal', duplex: 'None', color: 'color' } }, cfg);
			assert.equal(val2.valid, true);
			assert.equal(val2.statusCode, 0x0002);
			assert.equal(val2.substituted, true);

			const print1 = await sendPrintJob(Buffer.from('%PDF-1.4\n%%EOF'), {
				jobName: 'InkDrop-SUB1',
				printOptions: { copies: 1, paperSize: 'Letter', duplex: 'None', color: 'monochrome' },
			}, cfg);
			assert.equal(print1.protocol, 'ipp');
			assert.equal(print1.statusCode, 0x0002);
			assert.equal(print1.substituted, true);
			assert.equal(print1.jobId, 101);
		});
	});

	it('polls Get-Job-Attributes across pending, processing, stopped, canceled, aborted, and completed states', async () => {
		const sequence = [
			{ state: 3, reason: 'none', impressions: 0 },
			{ state: 5, reason: 'job-printing', impressions: 1 },
			{ state: 6, reason: 'printer-stopped', impressions: 1 },
			{ state: 7, reason: 'job-canceled-by-user', impressions: 1 },
			{ state: 8, reason: 'aborted-by-system', impressions: 0 },
			{ state: 9, reason: 'job-completed-successfully', impressions: 2 },
		];
		let idx = 0;

		await withMockIppServer(({ res, opId, requestId }) => {
			assert.equal(opId, IPP_OP_GET_JOB_ATTRIBUTES);
			const current = sequence[idx++];
			const reply = buildIppReply({
				statusCode: 0x0000,
				requestId,
				groupTag: 0x02,
				attrs: [
					encodeAttr(TAG_INTEGER, 'job-id', 55),
					encodeAttr(TAG_ENUM, 'job-state', current.state),
					encodeAttr(TAG_KEYWORD, 'job-state-reasons', current.reason),
					encodeAttr(TAG_INTEGER, 'job-impressions-completed', current.impressions),
				],
			});
			res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
			res.end(reply);
		}, async (cfg) => {
			for (const expected of sequence) {
				const result = await getJobAttributes(55, cfg);
				assert.equal(result.ok, true);
				assert.equal(result.jobId, 55);
				assert.equal(result.jobState, expected.state);
				assert.equal(result.jobStateName, IPP_JOB_STATES[expected.state]);
				assert.deepEqual(result.jobStateReasons, [expected.reason]);
				assert.equal(result.impressionsCompleted, expected.impressions);
			}
		});
	});

	it('falls back from IPP/2.0 to IPP/1.1 when printer returns 0x0503 (version-not-supported)', async () => {
		const versionsSeen = [];
		await withMockIppServer(({ res, versionMajor, versionMinor, opId, requestId }) => {
			versionsSeen.push(`${versionMajor}.${versionMinor}`);
			assert.equal(opId, IPP_OP_GET_PRINTER_ATTRIBUTES);
			if (versionMajor === 2) {
				const reply = buildIppReply({ versionMajor: 1, versionMinor: 1, statusCode: 0x0503, requestId });
				res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
				return res.end(reply);
			}
			const reply = buildIppReply({
				versionMajor: 1,
				versionMinor: 1,
				statusCode: 0x0000,
				requestId,
				groupTag: 0x04,
				attrs: [
					encodeAttr(TAG_ENUM, 'printer-state', 3),
					encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
					encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'none'),
					encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format-supported', 'application/pdf'),
				],
			});
			res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
			res.end(reply);
		}, async (cfg) => {
			const status = await checkPrinterReady(cfg);
			assert.equal(status.ready, true);
			assert.deepEqual(versionsSeen, ['2.0', '1.1']);
		});
	});

	it('times out cleanly when IPP server stalls past timeout threshold', async () => {
		const server = http.createServer((_req, _res) => {
			// Intentionally hold connection open to trigger client socket timeout
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = server.address().port;
		const cfg = {
			mode: 'ipp',
			ip: '127.0.0.1',
			port,
			uri: `ipp://127.0.0.1:${port}/ipp/print`,
			allowInsecureTls: false,
		};
		try {
			await assert.rejects(
				() => checkPrinterReady(cfg),
				/timed out/i
			);
		} finally {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it('validates getJobAttributes arguments and returns simulate defaults', async () => {
		await assert.rejects(() => getJobAttributes(0, { mode: 'ipp', uri: 'ipp://127.0.0.1:631/ipp/print' }), /positive integer/i);
		await assert.rejects(() => getJobAttributes(-3, { mode: 'ipp', uri: 'ipp://127.0.0.1:631/ipp/print' }), /positive integer/i);
		await assert.rejects(() => getJobAttributes(1, { mode: 'pjl' }), /only supported in ipp or simulate/i);

		const sim = await getJobAttributes(7, { mode: 'simulate' });
		assert.equal(sim.ok, true);
		assert.equal(sim.simulated, true);
		assert.equal(sim.jobState, 9);
		assert.equal(sim.jobStateName, 'completed');
	});

	it('rejects malformed IPP response buffers shorter than 8 bytes', () => {
		assert.throws(() => parseIppResponse(Buffer.from([1, 2, 3])), /shorter than 8 bytes/i);
	});
});

describe('3-engine router, ZPL TCP mock, finishing, croppers & per-engine telemetry', () => {
	it('defaults label and photo engines to disabled when feature flags are unset', async () => {
		const cfgs = getEngineConfigs({});
		assert.equal(cfgs.document.enabled, true);
		assert.equal(cfgs.label.enabled, false);
		assert.equal(cfgs.photo.enabled, false);
		assert.equal(cfgs.document.finishingEnabled, false);

		const labelStatus = await checkEngineReady('label', cfgs.label);
		const photoStatus = await checkEngineReady('photo', cfgs.photo);
		assert.equal(labelStatus.enabled, false);
		assert.equal(labelStatus.ready, false);
		assert.equal(photoStatus.enabled, false);
		assert.equal(photoStatus.ready, false);
		await assert.rejects(() => sendEngineJob('label', Buffer.from('^XA^XZ'), {}, cfgs.label), /disabled/i);
		await assert.rejects(() => sendEngineJob('photo', Buffer.from('img'), {}, cfgs.photo), /disabled/i);
	});

	it('encodes cardstock media-type, staple finishing, duplexEdge, orientation, and scaleMode attributes', () => {
		const ippOpts = mapPrintOptionsToIpp({
			copies: 2,
			paperSize: 'Letter',
			duplexEdge: 'short_edge',
			color: 'color',
			cardstock: true,
			staple: true,
			orientation: 'landscape',
			scaleMode: 'actual_size',
		});
		assert.equal(ippOpts.sides, 'two-sided-short-edge');
		assert.equal(ippOpts.mediaType, IPP_MEDIA_TYPE_CARDSTOCK);
		assert.equal(ippOpts.finishing, IPP_FINISHINGS_STAPLE);
		assert.equal(ippOpts.orientationRequested, 4);
		assert.equal(ippOpts.printScaling, 'none');
		assert.equal(mapPrintOptionsToIpp({ duplexEdge: 'long_edge', scaleMode: 'fit' }).sides, 'two-sided-long-edge');
		assert.equal(mapPrintOptionsToIpp({ duplexEdge: 'two-sided-short-edge', scaleMode: 'actual' }).sides, 'two-sided-short-edge');
		assert.equal(mapPrintOptionsToIpp({ scaleMode: 'actual' }).printScaling, 'none');

		const attrs = buildDocumentJobAttrs(ippOpts, { includeFinishing: true });
		const joined = Buffer.concat(attrs);
		assert.ok(joined.includes(Buffer.from('media-type', 'utf8')));
		assert.ok(joined.includes(Buffer.from('cardstock', 'utf8')));
		assert.ok(joined.includes(Buffer.from('finishings', 'utf8')));
		assert.ok(joined.includes(Buffer.from('orientation-requested', 'utf8')));
		assert.ok(joined.includes(Buffer.from('print-scaling', 'utf8')));
	});

	it('reports cardstockSupported and stapleSupported capabilities from IPP attributes', async () => {
		await withMockIppServer(({ res, requestId }) => {
			const reply = buildIppReply({
				statusCode: 0x0000,
				requestId,
				groupTag: 0x04,
				attrs: [
					encodeAttr(TAG_ENUM, 'printer-state', 3),
					encodeAttr(TAG_BOOLEAN, 'printer-is-accepting-jobs', true),
					encodeAttr(TAG_KEYWORD, 'printer-state-reasons', 'none'),
					encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format-supported', 'application/pdf'),
					encodeAttr(TAG_KEYWORD, 'media-type-supported', 'stationery'),
					encodeAttr(TAG_KEYWORD, '', 'cardstock'),
					encodeAttr(TAG_ENUM, 'finishings-supported', 3),
					encodeAttr(TAG_ENUM, '', IPP_FINISHINGS_STAPLE),
				],
			});
			res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': reply.length });
			res.end(reply);
		}, async (cfg) => {
			const status = await checkPrinterReady(cfg);
			assert.equal(status.ready, true);
			assert.equal(status.capabilities.cardstockSupported, true);
			assert.equal(status.capabilities.stapleSupported, true);
		});
	});

	it('sends ZPL payload to a loopback TCP-9100 mock server for the label engine', async () => {
		const received = [];
		const server = net.createServer((socket) => {
			socket.on('data', (chunk) => received.push(chunk));
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = server.address().port;
		const labelCfg = { engine: 'label', enabled: true, mode: 'zpl', ip: '127.0.0.1', port, dpi: 203 };
		try {
			const probe = await checkEngineReady('label', labelCfg);
			assert.equal(probe.ready, true);
			const res = await sendEngineJob('label', Buffer.from('raw-label-data'), { printOptions: { copies: 3 } }, labelCfg);
			assert.equal(res.protocol, 'zpl-9100');
			const zplStr = Buffer.concat(received).toString('ascii');
			assert.ok(zplStr.startsWith('^XA'));
			assert.ok(zplStr.includes('^PW812'));
			assert.ok(zplStr.includes('^LL1218'));
			assert.ok(zplStr.includes('^PQ3'));
			assert.ok(zplStr.trimEnd().endsWith('^XZ'));

			const passthrough = buildZplLabelPayload(Buffer.from('^XA^FO10,10^FDHi^FS^XZ'));
			assert.equal(passthrough.toString('ascii'), '^XA^FO10,10^FDHi^FS^XZ');
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it('simulates both label and photo engines when enabled in simulate mode', async () => {
		const labelRes = await sendEngineJob('label', Buffer.from('^XA^XZ'), {}, { engine: 'label', enabled: true, mode: 'simulate', dpi: 203 });
		const photoRes = await sendEngineJob('photo', Buffer.from('png'), {}, { engine: 'photo', enabled: true, mode: 'simulate', sizesSupported: ['4x6', '5x7', '6x8'] });
		assert.equal(labelRes.protocol, 'simulate');
		assert.equal(photoRes.protocol, 'simulate');
	});

	it('crops 8.5x11 PDF / PNG to 4x6 shipping label at 203 and 300 DPI', async () => {
		const doc = await PDFDocument.create();
		const page = doc.addPage([612, 792]);
		page.drawRectangle({ x: 36, y: 360, width: 288, height: 396 });
		const pdfBytes = Buffer.from(await doc.save());

		const out203 = await cropShippingLabel(pdfBytes, { dpi: 203 });
		assert.equal(out203.widthPx, 812);
		assert.equal(out203.heightPx, 1218);
		assert.deepEqual(out203.pagePt, { width: 288, height: 432 });
		const croppedDoc = await PDFDocument.load(out203.pdfBuffer);
		const { width, height } = croppedDoc.getPage(0).getSize();
		assert.equal(Math.round(width), 288);
		assert.equal(Math.round(height), 432);

		const pngInput = await sharp({ create: { width: 1000, height: 1500, channels: 3, background: '#ffffff' } }).png().toBuffer();
		const out300 = await cropShippingLabel(null, { dpi: 300, sourcePngBuffer: pngInput });
		assert.equal(out300.widthPx, 1200);
		assert.equal(out300.heightPx, 1800);
		assert.ok(Buffer.isBuffer(out300.pngBuffer));
	});

	it('crops 4x6 / 5x7 / 6x8 photos and flags low-DPI warning on small images', async () => {
		const hiRes = await sharp({ create: { width: 1800, height: 2400, channels: 3, background: '#cccccc' } }).png().toBuffer();
		const out6x8 = await cropPhotoForSize(hiRes, { size: '6x8', dpi: 300 });
		assert.equal(out6x8.widthPx, 1800);
		assert.equal(out6x8.heightPx, 2400);
		assert.equal(out6x8.lowDpiWarning, false);

		const outPassport = await cropPhotoForSize(hiRes, { passport: true, dpi: 300 });
		assert.equal(outPassport.size, 'passport-50x70mm');
		assert.equal(outPassport.passport, true);

		const lowRes = await sharp({ create: { width: 300, height: 450, channels: 3, background: '#999999' } }).png().toBuffer();
		const outLow = await cropPhotoForSize(lowRes, { size: '4x6', dpi: 300, minDpi: 150 });
		assert.equal(outLow.widthPx, 1200);
		assert.equal(outLow.heightPx, 1800);
		assert.equal(outLow.lowDpiWarning, true);
		assert.match(outLow.warningMessage, /low resolution/i);
	});

	it('reports per-engine telemetry degradation without blocking document engine', async () => {
		const snap = await collectTelemetry({
			checkAllEnginesReadyFn: async () => ({
				document: { enabled: true, ready: true, mode: 'simulate', state: 3, reasons: [], fatalReasons: [], markers: [] },
				label: { enabled: true, ready: false, mode: 'zpl', state: 5, reasons: ['media-empty'], fatalReasons: ['media-empty'], markers: [] },
				photo: { enabled: true, ready: true, mode: 'simulate', state: 3, reasons: [], fatalReasons: [], markers: [{ name: 'ribbon', level: 8 }] },
			}),
			uploadsDir: process.cwd(),
			lowTonerPct: 15,
		});
		assert.equal(snap.status, 'ok');
		assert.equal(snap.printer.ready, true);
		assert.equal(snap.engines.document.ready, true);
		assert.equal(snap.engines.label.ready, false);
		assert.equal(snap.engines.label.degraded, true);
		assert.equal(snap.engines.photo.degraded, true);
		assert.deepEqual(snap.degradedEngines, ['label', 'photo']);
	});
});

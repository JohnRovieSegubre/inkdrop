'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
	IPP_OP_PRINT_JOB,
	IPP_OP_VALIDATE_JOB,
	IPP_OP_GET_JOB_ATTRIBUTES,
	IPP_OP_GET_PRINTER_ATTRIBUTES,
	IPP_JOB_STATES,
	TAG_INTEGER,
	TAG_BOOLEAN,
	TAG_ENUM,
	TAG_KEYWORD,
	TAG_MIME_MEDIA_TYPE,
	encodeAttr,
	parseIppResponse,
	checkPrinterReady,
	validatePrintJob,
	getJobAttributes,
	sendPrintJob,
} = require('../printer');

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

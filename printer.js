'use strict';

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

// IPP version & operation IDs (RFC 8010 / 8011)
const IPP_OP_PRINT_JOB = 0x0002;
const IPP_OP_VALIDATE_JOB = 0x0004;
const IPP_OP_GET_JOB_ATTRIBUTES = 0x0009;
const IPP_OP_GET_PRINTER_ATTRIBUTES = 0x000b;

const IPP_FINISHINGS_NONE = 3;
const IPP_FINISHINGS_STAPLE = 4;
const IPP_MEDIA_TYPE_CARDSTOCK = 'cardstock';
const ENGINE_TYPES = new Set(['document', 'label', 'photo']);

const IPP_JOB_STATES = {
	3: 'pending',
	4: 'pending-held',
	5: 'processing',
	6: 'processing-stopped',
	7: 'canceled',
	8: 'aborted',
	9: 'completed',
};

// Delimiter tags
const TAG_OPERATION_ATTRIBUTES = 0x01;
const TAG_JOB_ATTRIBUTES = 0x02;
const TAG_END_OF_ATTRIBUTES = 0x03;
const TAG_PRINTER_ATTRIBUTES = 0x04;
const TAG_UNSUPPORTED_ATTRIBUTES = 0x05;

// Value tags
const TAG_INTEGER = 0x21;
const TAG_BOOLEAN = 0x22;
const TAG_ENUM = 0x23;
const TAG_TEXT_WITHOUT_LANG = 0x41;
const TAG_NAME_WITHOUT_LANG = 0x42;
const TAG_KEYWORD = 0x44;
const TAG_URI = 0x45;
const TAG_CHARSET = 0x47;
const TAG_NATURAL_LANGUAGE = 0x48;
const TAG_MIME_MEDIA_TYPE = 0x49;

const FATAL_PRINTER_REASONS = new Set([
	'media-empty',
	'media-needed',
	'media-jam',
	'door-open',
	'interlock-open',
	'toner-empty',
	'marker-supply-empty',
	'offline',
	'paused',
	'fuser-over-temp',
	'fuser-under-temp',
	'input-tray-missing',
]);

function encodeAttr(tag, name, value) {
	const nameBuf = Buffer.from(name, 'utf8');
	let valBuf;
	if (tag === TAG_INTEGER || tag === TAG_ENUM) {
		valBuf = Buffer.alloc(4);
		valBuf.writeInt32BE(Number(value), 0);
	} else if (tag === TAG_BOOLEAN) {
		valBuf = Buffer.from([value ? 1 : 0]);
	} else if (Buffer.isBuffer(value)) {
		valBuf = value;
	} else {
		valBuf = Buffer.from(String(value), 'utf8');
	}
	const out = Buffer.alloc(1 + 2 + nameBuf.length + 2 + valBuf.length);
	let offset = 0;
	out.writeUInt8(tag, offset); offset += 1;
	out.writeUInt16BE(nameBuf.length, offset); offset += 2;
	nameBuf.copy(out, offset); offset += nameBuf.length;
	out.writeUInt16BE(valBuf.length, offset); offset += 2;
	valBuf.copy(out, offset);
	return out;
}

function encode1setOfKeyword(name, values) {
	const chunks = [];
	values.forEach((v, idx) => {
		chunks.push(encodeAttr(TAG_KEYWORD, idx === 0 ? name : '', v));
	});
	return chunks;
}

function buildIppRequest({
	operationId,
	requestId = 1,
	versionMajor = 2,
	versionMinor = 0,
	operationAttributes = [],
	jobAttributes = [],
	documentBuffer = null,
}) {
	const header = Buffer.alloc(8);
	header.writeInt8(versionMajor, 0);
	header.writeInt8(versionMinor, 1);
	header.writeInt16BE(operationId, 2);
	header.writeInt32BE(requestId, 4);

	const parts = [header, Buffer.from([TAG_OPERATION_ATTRIBUTES])];
	for (const attr of operationAttributes) {
		parts.push(attr);
	}
	if (jobAttributes.length > 0) {
		parts.push(Buffer.from([TAG_JOB_ATTRIBUTES]));
		for (const attr of jobAttributes) {
			parts.push(attr);
		}
	}
	parts.push(Buffer.from([TAG_END_OF_ATTRIBUTES]));
	if (documentBuffer && documentBuffer.length > 0) {
		parts.push(documentBuffer);
	}
	return Buffer.concat(parts);
}

function parseIppResponse(buf) {
	if (!Buffer.isBuffer(buf) || buf.length < 8) {
		throw new Error('Invalid IPP response: buffer shorter than 8 bytes.');
	}
	const versionMajor = buf.readInt8(0);
	const versionMinor = buf.readInt8(1);
	const statusCode = buf.readUInt16BE(2);
	const requestId = buf.readInt32BE(4);

	const groups = {
		operation: {},
		job: {},
		printer: {},
		unsupported: {},
	};

	let currentGroup = null;
	let lastAttrName = null;
	let offset = 8;

	while (offset < buf.length) {
		const tag = buf.readUInt8(offset);
		offset += 1;

		if (tag === TAG_END_OF_ATTRIBUTES) break;
		if (tag <= 0x0f) {
			if (tag === TAG_OPERATION_ATTRIBUTES) currentGroup = groups.operation;
			else if (tag === TAG_JOB_ATTRIBUTES) currentGroup = groups.job;
			else if (tag === TAG_PRINTER_ATTRIBUTES) currentGroup = groups.printer;
			else if (tag === TAG_UNSUPPORTED_ATTRIBUTES) currentGroup = groups.unsupported;
			else currentGroup = null;
			lastAttrName = null;
			continue;
		}

		if (offset + 2 > buf.length) break;
		const nameLen = buf.readUInt16BE(offset);
		offset += 2;
		if (offset + nameLen > buf.length) break;
		const name = nameLen > 0 ? buf.subarray(offset, offset + nameLen).toString('utf8') : lastAttrName;
		offset += nameLen;
		lastAttrName = name;

		if (offset + 2 > buf.length) break;
		const valLen = buf.readUInt16BE(offset);
		offset += 2;
		if (offset + valLen > buf.length) break;
		const valSlice = buf.subarray(offset, offset + valLen);
		offset += valLen;

		if (!currentGroup || !name) continue;

		let parsed;
		if ((tag === TAG_INTEGER || tag === TAG_ENUM) && valLen === 4) {
			parsed = valSlice.readInt32BE(0);
		} else if (tag === TAG_BOOLEAN && valLen === 1) {
			parsed = valSlice.readUInt8(0) !== 0;
		} else if (
			tag === TAG_TEXT_WITHOUT_LANG ||
			tag === TAG_NAME_WITHOUT_LANG ||
			tag === TAG_KEYWORD ||
			tag === TAG_URI ||
			tag === TAG_CHARSET ||
			tag === TAG_NATURAL_LANGUAGE ||
			tag === TAG_MIME_MEDIA_TYPE
		) {
			parsed = valSlice.toString('utf8');
		} else {
			parsed = valSlice;
		}

		if (Object.prototype.hasOwnProperty.call(currentGroup, name)) {
			if (Array.isArray(currentGroup[name])) currentGroup[name].push(parsed);
			else currentGroup[name] = [currentGroup[name], parsed];
		} else {
			currentGroup[name] = parsed;
		}
	}

	return {
		version: `${versionMajor}.${versionMinor}`,
		statusCode,
		requestId,
		ok: statusCode >= 0x0000 && statusCode <= 0x00ff,
		attributes: groups,
	};
}

function getPrinterConfig(env = process.env) {
	const mode = String(env.PRINTER_MODE || 'simulate').trim().toLowerCase();
	const ip = String(env.PRINTER_IP || '192.168.1.50').trim();
	const rawPort = parseInt(env.PRINTER_PORT || (mode === 'ipp' ? '631' : '9100'), 10);
	const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535
		? rawPort
		: (mode === 'ipp' ? 631 : 9100);
	const ippPath = String(env.PRINTER_IPP_PATH || '/ipp/print').trim() || '/ipp/print';
	const useTls = env.PRINTER_USE_TLS === 'true';
	const allowInsecureTls = env.PRINTER_ALLOW_INSECURE_TLS === 'true';
	const explicitUri = String(env.PRINTER_URI || '').trim();
	const uri = explicitUri || `${useTls ? 'ipps' : 'ipp'}://${ip}:${port}${ippPath.startsWith('/') ? ippPath : `/${ippPath}`}`;
	const finishingEnabled = env.ENABLE_FINISHING === 'true';
	return { mode, ip, port, ippPath, useTls, allowInsecureTls, uri, finishingEnabled };
}

function getEngineConfigs(env = process.env) {
	const docCfg = getPrinterConfig(env);
	const labelMode = String(env.LABEL_PRINTER_MODE || 'simulate').trim().toLowerCase();
	const labelIp = String(env.LABEL_PRINTER_IP || '192.168.1.51').trim();
	const rawLabelPort = parseInt(env.LABEL_PRINTER_PORT || '9100', 10);
	const labelPort = Number.isFinite(rawLabelPort) && rawLabelPort > 0 && rawLabelPort <= 65535 ? rawLabelPort : 9100;
	const labelDpi = String(env.LABEL_PRINTER_DPI || '203').trim() === '300' ? 300 : 203;

	const photoMode = String(env.PHOTO_PRINTER_MODE || 'simulate').trim().toLowerCase();
	const photoIp = String(env.PHOTO_PRINTER_IP || '192.168.1.52').trim();
	const rawPhotoPort = parseInt(env.PHOTO_PRINTER_PORT || '631', 10);
	const photoPort = Number.isFinite(rawPhotoPort) && rawPhotoPort > 0 && rawPhotoPort <= 65535 ? rawPhotoPort : 631;
	const photoIppPath = String(env.PHOTO_PRINTER_IPP_PATH || '/ipp/print').trim() || '/ipp/print';
	const photoUseTls = env.PHOTO_PRINTER_USE_TLS === 'true';
	const photoUri = String(env.PHOTO_PRINTER_URI || '').trim()
		|| `${photoUseTls ? 'ipps' : 'ipp'}://${photoIp}:${photoPort}${photoIppPath.startsWith('/') ? photoIppPath : `/${photoIppPath}`}`;

	return {
		document: {
			engine: 'document',
			enabled: true,
			...docCfg,
		},
		label: {
			engine: 'label',
			enabled: env.ENABLE_LABEL_PRINTER === 'true',
			mode: labelMode,
			ip: labelIp,
			port: labelPort,
			dpi: labelDpi,
		},
		photo: {
			engine: 'photo',
			enabled: env.ENABLE_PHOTO_PRINTER === 'true',
			mode: photoMode,
			ip: photoIp,
			port: photoPort,
			ippPath: photoIppPath,
			useTls: photoUseTls,
			allowInsecureTls: env.PHOTO_PRINTER_ALLOW_INSECURE_TLS === 'true',
			uri: photoUri,
			sizesSupported: ['4x6', '5x7', '6x8'],
		},
	};
}

function getEngineConfig(engineType = 'document', env = process.env) {
	const key = String(engineType || 'document').trim().toLowerCase();
	if (!ENGINE_TYPES.has(key)) {
		throw new Error(`Unsupported printer engine "${engineType}". Use document, label, or photo.`);
	}
	return getEngineConfigs(env)[key];
}

function sendIppHttpRequest(printerUri, bodyBuffer, { timeoutMs = 10000, allowInsecureTls = false } = {}) {
	return new Promise((resolve, reject) => {
		const parsed = new URL(printerUri);
		const isTls = parsed.protocol === 'ipps:' || parsed.protocol === 'https:';
		const transport = isTls ? https : http;
		const defaultPort = isTls ? 631 : 631;
		const agent = isTls && allowInsecureTls ? new https.Agent({ rejectUnauthorized: false }) : undefined;

		const req = transport.request({
			hostname: parsed.hostname,
			port: parsed.port || defaultPort,
			path: `${parsed.pathname}${parsed.search}`,
			method: 'POST',
			headers: {
				'Content-Type': 'application/ipp',
				'Content-Length': bodyBuffer.length,
			},
			agent,
			timeout: timeoutMs,
		}, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => {
				if (res.statusCode !== 200) {
					return reject(new Error(`IPP HTTP error ${res.statusCode || 'unknown'} from ${printerUri}`));
				}
				try {
					resolve(parseIppResponse(Buffer.concat(chunks)));
				} catch (err) {
					reject(err);
				}
			});
		});

		req.on('timeout', () => {
			req.destroy(new Error(`IPP request timed out after ${timeoutMs}ms`));
		});
		req.on('error', reject);
		req.end(bodyBuffer);
	});
}

function mapPrintOptionsToIpp(printOptions) {
	const copies = Math.max(1, Math.min(99, parseInt(printOptions?.copies, 10) || 1));
	const explicitEdge = String(printOptions?.duplexEdge || '').trim().toLowerCase();
	const sides = explicitEdge === 'long_edge' || explicitEdge === 'two-sided-long-edge'
		? 'two-sided-long-edge'
		: (explicitEdge === 'short_edge' || explicitEdge === 'two-sided-short-edge'
			? 'two-sided-short-edge'
			: (printOptions?.duplex === 'DuplexNoTumble'
				? 'two-sided-long-edge'
				: (printOptions?.duplex === 'DuplexTumble' ? 'two-sided-short-edge' : 'one-sided')));
	const media = printOptions?.paperSize === 'Legal' ? 'na_legal_8.5x14in' : 'na_letter_8.5x11in';
	const colorMode = printOptions?.color === 'color' ? 'color' : 'monochrome';
	const wantsCardstock = printOptions?.cardstock === true
		|| String(printOptions?.mediaType || '').trim().toLowerCase() === IPP_MEDIA_TYPE_CARDSTOCK;
	const mediaType = wantsCardstock ? IPP_MEDIA_TYPE_CARDSTOCK : null;
	const wantsStaple = printOptions?.staple === true
		|| String(printOptions?.finishing || '').trim().toLowerCase() === 'staple';
	const finishing = wantsStaple ? IPP_FINISHINGS_STAPLE : null;
	const rawOrient = String(printOptions?.orientation || '').trim().toLowerCase();
	const orientationRequested = rawOrient === 'portrait' ? 3 : (rawOrient === 'landscape' ? 4 : null);
	const rawScale = String(printOptions?.scaleMode || '').trim().toLowerCase();
	const printScaling = rawScale === 'actual_size' || rawScale === 'actual' ? 'none' : (rawScale === 'fit' ? 'fit' : null);
	return { copies, sides, media, colorMode, mediaType, finishing, orientationRequested, printScaling };
}

function buildDocumentJobAttrs(ippOpts, { includeFinishing = false } = {}) {
	const jobAttrs = [
		encodeAttr(TAG_INTEGER, 'copies', ippOpts.copies),
		encodeAttr(TAG_KEYWORD, 'sides', ippOpts.sides),
		encodeAttr(TAG_KEYWORD, 'media', ippOpts.media),
		encodeAttr(TAG_KEYWORD, 'print-color-mode', ippOpts.colorMode),
	];
	if (includeFinishing) {
		if (ippOpts.mediaType) {
			jobAttrs.push(encodeAttr(TAG_KEYWORD, 'media-type', ippOpts.mediaType));
		}
		if (ippOpts.finishing !== null) {
			jobAttrs.push(encodeAttr(TAG_ENUM, 'finishings', ippOpts.finishing));
		}
	}
	if (ippOpts.orientationRequested !== null) {
		jobAttrs.push(encodeAttr(TAG_ENUM, 'orientation-requested', ippOpts.orientationRequested));
	}
	if (ippOpts.printScaling) {
		jobAttrs.push(encodeAttr(TAG_KEYWORD, 'print-scaling', ippOpts.printScaling));
	}
	return jobAttrs;
}

function buildZplLabelPayload(labelBuffer, { dpi = 203, widthIn = 4, heightIn = 6, copies = 1 } = {}) {
	if (Buffer.isBuffer(labelBuffer)) {
		const prefix = labelBuffer.subarray(0, 16).toString('ascii').trimStart();
		if (prefix.startsWith('^XA')) {
			return labelBuffer;
		}
	}
	const safeDpi = Number(dpi) === 300 ? 300 : 203;
	const pw = Math.round(Number(widthIn || 4) * safeDpi);
	const ll = Math.round(Number(heightIn || 6) * safeDpi);
	const safeCopies = Math.max(1, Math.min(99, parseInt(copies, 10) || 1));
	const sizeBytes = Buffer.isBuffer(labelBuffer) ? labelBuffer.length : 0;
	const zpl = [
		'^XA',
		`^PW${pw}`,
		`^LL${ll}`,
		`^PQ${safeCopies}`,
		'^FO24,24^A0N,28,28^FDInkDrop Thermal Label^FS',
		`^FO24,64^A0N,22,22^FDBytes:${sizeBytes} DPI:${safeDpi}^FS`,
		'^XZ',
	].join('\r\n') + '\r\n';
	return Buffer.from(zpl, 'ascii');
}

function sendTcpRaw(host, port, payload, timeoutMs = 15000) {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ host, port });
		let settled = false;
		socket.setTimeout(timeoutMs);
		socket.on('timeout', () => {
			if (!settled) {
				settled = true;
				socket.destroy(new Error(`TCP print timed out after ${timeoutMs}ms`));
			}
		});
		socket.on('error', (err) => {
			if (!settled) {
				settled = true;
				reject(err);
			}
		});
		socket.on('connect', () => {
			socket.end(payload);
		});
		socket.on('close', (hadError) => {
			if (!settled && !hadError) {
				settled = true;
				resolve();
			}
		});
	});
}

function buildPjlJob(pdfBuffer, printOptions) {
	const copies = Math.max(1, Math.min(99, parseInt(printOptions?.copies, 10) || 1));
	const paper = printOptions?.paperSize === 'Legal' ? 'LEGAL' : 'LETTER';
	const isDuplex = printOptions?.duplex === 'DuplexNoTumble' || printOptions?.duplex === 'DuplexTumble';
	const binding = printOptions?.duplex === 'DuplexTumble' ? 'SHORTEDGE' : 'LONGEDGE';
	const renderMode = printOptions?.color === 'color' ? 'COLOR' : 'GRAYSCALE';

	const lines = [
		'\x1b%-12345X@PJL',
		'@PJL JOB NAME="InkDrop"',
		`@PJL SET COPIES=${copies}`,
		`@PJL SET PAPER=${paper}`,
		`@PJL SET DUPLEX=${isDuplex ? 'ON' : 'OFF'}`,
	];
	if (isDuplex) lines.push(`@PJL SET BINDING=${binding}`);
	lines.push(`@PJL SET RENDERMODE=${renderMode}`);
	lines.push('@PJL ENTER LANGUAGE=PDF');

	const header = Buffer.from(`${lines.join('\r\n')}\r\n`, 'ascii');
	const footer = Buffer.from('\x1b%-12345X@PJL\r\n@PJL EOJ NAME="InkDrop"\r\n\x1b%-12345X', 'ascii');
	return Buffer.concat([header, pdfBuffer, footer]);
}

async function sendIppWithFallback(printerUri, buildArgs, httpOpts) {
	const req2 = buildIppRequest({ ...buildArgs, versionMajor: 2, versionMinor: 0 });
	const res = await sendIppHttpRequest(printerUri, req2, httpOpts);
	// Retry once with IPP/1.1 if server returns version-not-supported (0x0503)
	if (res.statusCode === 0x0503) {
		const req1 = buildIppRequest({ ...buildArgs, versionMajor: 1, versionMinor: 1 });
		return sendIppHttpRequest(printerUri, req1, httpOpts);
	}
	return res;
}

function probeTcpPort(host, port, timeoutMs = 3000) {
	return new Promise((resolve) => {
		const socket = net.createConnection({ host, port });
		let settled = false;
		const finish = (ok, error) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(ok ? { ok: true } : { ok: false, error });
		};
		socket.setTimeout(timeoutMs);
		socket.on('connect', () => finish(true));
		socket.on('timeout', () => finish(false, `TCP probe timed out after ${timeoutMs}ms`));
		socket.on('error', (err) => finish(false, err.message));
	});
}

async function checkPrinterReady(cfg = getPrinterConfig()) {
	if (cfg.mode === 'simulate') {
		return { ready: true, mode: 'simulate', simulated: true };
	}
	if (cfg.mode === 'pjl') {
		const probe = await probeTcpPort(cfg.ip, cfg.port, 3000);
		return {
			ready: probe.ok,
			mode: 'pjl',
			reason: probe.ok ? undefined : `Cannot reach PJL printer at ${cfg.ip}:${cfg.port} (${probe.error})`,
		};
	}
	if (cfg.mode !== 'ipp') {
		return { ready: false, mode: cfg.mode, reason: `Unsupported PRINTER_MODE: ${cfg.mode}` };
	}
	const opAttrs = [
		encodeAttr(TAG_CHARSET, 'attributes-charset', 'utf-8'),
		encodeAttr(TAG_NATURAL_LANGUAGE, 'attributes-natural-language', 'en'),
		encodeAttr(TAG_URI, 'printer-uri', cfg.uri),
		...encode1setOfKeyword('requested-attributes', [
			'printer-state',
			'printer-state-reasons',
			'printer-is-accepting-jobs',
			'document-format-supported',
			'sides-supported',
			'media-supported',
			'media-type-supported',
			'finishings-supported',
			'color-supported',
			'print-color-mode-supported',
			'copies-supported',
			'marker-levels',
			'marker-names',
			'marker-low-levels',
		]),
	];
	const res = await sendIppWithFallback(
		cfg.uri,
		{ operationId: IPP_OP_GET_PRINTER_ATTRIBUTES, requestId: 1, operationAttributes: opAttrs },
		{ timeoutMs: 4000, allowInsecureTls: cfg.allowInsecureTls }
	);
	if (!res.ok) {
		return { ready: false, mode: 'ipp', reason: `IPP status 0x${res.statusCode.toString(16)}` };
	}
	const p = res.attributes.printer;
	const state = p['printer-state'];
	const rawReasons = p['printer-state-reasons'];
	const reasons = Array.isArray(rawReasons) ? rawReasons : (rawReasons ? [rawReasons] : []);
	const normalizedReasons = reasons.map((r) => String(r).replace(/-(report|warning|error)$/i, ''));
	const fatal = normalizedReasons.filter((r) => FATAL_PRINTER_REASONS.has(r));
	const accepting = p['printer-is-accepting-jobs'] !== false;
	const rawFormats = p['document-format-supported'];
	const documentFormats = Array.isArray(rawFormats) ? rawFormats : (rawFormats ? [rawFormats] : []);
	const pdfSupported = documentFormats.length === 0
		|| documentFormats.some((f) => String(f).toLowerCase() === 'application/pdf');
	const toArr = (v) => (Array.isArray(v) ? v : (v !== undefined && v !== null ? [v] : []));
	const sidesSupported = toArr(p['sides-supported']).map(String);
	const mediaSupported = toArr(p['media-supported']).map(String);
	const mediaTypesSupported = toArr(p['media-type-supported']).map(String);
	const finishingsSupported = toArr(p['finishings-supported']).map((v) => Number(v)).filter(Number.isFinite);
	const colorModesSupported = toArr(p['print-color-mode-supported']).map(String);
	const colorSupportedAttr = p['color-supported'];
	const duplexSupported = sidesSupported.length === 0
		|| sidesSupported.some((s) => s === 'two-sided-long-edge' || s === 'two-sided-short-edge');
	const legalSupported = mediaSupported.length === 0
		|| mediaSupported.some((m) => String(m).toLowerCase().includes('legal'));
	const colorSupported = colorSupportedAttr !== undefined
		? Boolean(colorSupportedAttr)
		: (colorModesSupported.length === 0 || colorModesSupported.some((m) => String(m).toLowerCase() === 'color'));
	const cardstockSupported = mediaTypesSupported.some((t) => /cardstock|heavy|thick/i.test(t));
	const stapleSupported = finishingsSupported.includes(IPP_FINISHINGS_STAPLE);
	const capabilities = {
		duplexSupported,
		legalSupported,
		colorSupported,
		cardstockSupported,
		stapleSupported,
		sidesSupported,
		mediaSupported,
		mediaTypesSupported,
		finishingsSupported,
		colorModesSupported,
	};
	const rawMarkerLevels = toArr(p['marker-levels']).map((v) => Number(v));
	const rawMarkerNames = toArr(p['marker-names']).map(String);
	const rawMarkerLowLevels = toArr(p['marker-low-levels']).map((v) => Number(v));
	const markers = rawMarkerLevels.map((lvl, idx) => ({
		name: rawMarkerNames[idx] || `marker-${idx + 1}`,
		level: Number.isFinite(lvl) ? lvl : -2,
		lowLevel: Number.isFinite(rawMarkerLowLevels[idx]) ? rawMarkerLowLevels[idx] : null,
	}));
	const knownLevels = markers.map((m) => m.level).filter((l) => l >= 0 && l <= 100);
	const minMarkerLevel = knownLevels.length > 0 ? Math.min(...knownLevels) : null;

	const ready = state !== 5 && accepting && fatal.length === 0 && pdfSupported;
	return {
		ready,
		mode: 'ipp',
		state,
		accepting,
		reasons,
		fatalReasons: fatal,
		documentFormats,
		pdfSupported,
		capabilities,
		markers,
		minMarkerLevel,
		reason: !pdfSupported ? 'Printer does not advertise application/pdf support' : undefined,
	};
}

async function sendPrintJob(pdfBuffer, { jobName = 'InkDrop Job', printOptions = {} } = {}, cfg = getPrinterConfig()) {
	if (cfg.mode === 'simulate') {
		console.log(`[Printer:simulate] Target ${cfg.ip}:${cfg.port} — "${jobName}"`, printOptions);
		const simDelayMs = process.env.NODE_ENV === 'test' ? 10 : 1200;
		await new Promise((resolve) => setTimeout(resolve, simDelayMs));
		return { protocol: 'simulate', message: 'Sent to simulated printer', printOptions };
	}

	if (cfg.mode === 'pjl') {
		const payload = buildPjlJob(pdfBuffer, printOptions);
		await new Promise((resolve, reject) => {
			const socket = net.createConnection({ host: cfg.ip, port: cfg.port });
			let settled = false;
			socket.setTimeout(30000);
			socket.on('timeout', () => {
				if (!settled) {
					settled = true;
					socket.destroy(new Error('PJL TCP print timed out after 30000ms'));
				}
			});
			socket.on('error', (err) => {
				if (!settled) {
					settled = true;
					reject(err);
				}
			});
			socket.on('connect', () => {
				socket.end(payload);
			});
			socket.on('close', (hadError) => {
				if (!settled && !hadError) {
					settled = true;
					resolve();
				}
			});
		});
		return { protocol: 'pjl-9100', message: 'Sent to cabinet printer via PJL/9100', printOptions };
	}

	if (cfg.mode === 'ipp') {
		const ippOpts = mapPrintOptionsToIpp(printOptions);
		const opAttrs = [
			encodeAttr(TAG_CHARSET, 'attributes-charset', 'utf-8'),
			encodeAttr(TAG_NATURAL_LANGUAGE, 'attributes-natural-language', 'en'),
			encodeAttr(TAG_URI, 'printer-uri', cfg.uri),
			encodeAttr(TAG_NAME_WITHOUT_LANG, 'requesting-user-name', 'inkdrop'),
			encodeAttr(TAG_NAME_WITHOUT_LANG, 'job-name', String(jobName).slice(0, 80)),
			encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format', 'application/pdf'),
		];
		const jobAttrs = buildDocumentJobAttrs(ippOpts, { includeFinishing: Boolean(cfg.finishingEnabled) });
		const res = await sendIppWithFallback(
			cfg.uri,
			{
				operationId: IPP_OP_PRINT_JOB,
				requestId: (Math.floor(Date.now()) % 0x7ffffffe) + 1,
				operationAttributes: opAttrs,
				jobAttributes: jobAttrs,
				documentBuffer: pdfBuffer,
			},
			{ timeoutMs: 45000, allowInsecureTls: cfg.allowInsecureTls }
		);
		if (!res.ok) {
			throw new Error(`Printer rejected IPP Print-Job with status 0x${res.statusCode.toString(16)}`);
		}
		return {
			protocol: 'ipp',
			message: 'Sent to cabinet printer via IPP',
			statusCode: res.statusCode,
			substituted: res.statusCode === 0x0001 || res.statusCode === 0x0002,
			jobId: res.attributes.job['job-id'] ?? null,
			printOptions,
		};
	}

	throw new Error(`Unsupported PRINTER_MODE: "${cfg.mode}". Use simulate, ipp, or pjl.`);
}

async function validatePrintJob({ jobName = 'InkDrop Job', printOptions = {} } = {}, cfg = getPrinterConfig()) {
	if (cfg.mode === 'simulate') {
		return { valid: true, protocol: 'simulate', simulated: true };
	}
	if (cfg.mode === 'pjl') {
		const probe = await probeTcpPort(cfg.ip, cfg.port, 3000);
		return {
			valid: probe.ok,
			protocol: 'pjl',
			reason: probe.ok ? undefined : `Cannot reach PJL printer at ${cfg.ip}:${cfg.port} (${probe.error})`,
		};
	}
	if (cfg.mode !== 'ipp') {
		return { valid: false, protocol: cfg.mode, reason: `Unsupported PRINTER_MODE: ${cfg.mode}` };
	}
	const ippOpts = mapPrintOptionsToIpp(printOptions);
	const opAttrs = [
		encodeAttr(TAG_CHARSET, 'attributes-charset', 'utf-8'),
		encodeAttr(TAG_NATURAL_LANGUAGE, 'attributes-natural-language', 'en'),
		encodeAttr(TAG_URI, 'printer-uri', cfg.uri),
		encodeAttr(TAG_NAME_WITHOUT_LANG, 'requesting-user-name', 'inkdrop'),
		encodeAttr(TAG_NAME_WITHOUT_LANG, 'job-name', String(jobName).slice(0, 80)),
		encodeAttr(TAG_MIME_MEDIA_TYPE, 'document-format', 'application/pdf'),
	];
	const jobAttrs = buildDocumentJobAttrs(ippOpts, { includeFinishing: Boolean(cfg.finishingEnabled) });
	const res = await sendIppWithFallback(
		cfg.uri,
		{
			operationId: IPP_OP_VALIDATE_JOB,
			requestId: (Math.floor(Date.now()) % 0x7ffffffe) + 1,
			operationAttributes: opAttrs,
			jobAttributes: jobAttrs,
		},
		{ timeoutMs: 6000, allowInsecureTls: cfg.allowInsecureTls }
	);
	return {
		valid: res.ok,
		protocol: 'ipp',
		statusCode: res.statusCode,
		substituted: res.statusCode === 0x0001 || res.statusCode === 0x0002,
		unsupportedAttributes: res.attributes.unsupported || {},
		reason: res.ok ? undefined : `Printer rejected IPP Validate-Job with status 0x${res.statusCode.toString(16)}`,
	};
}

async function getJobAttributes(jobId, cfg = getPrinterConfig()) {
	const numericJobId = parseInt(jobId, 10);
	if (!Number.isInteger(numericJobId) || numericJobId < 1) {
		throw new Error('jobId must be a positive integer.');
	}
	if (cfg.mode === 'simulate') {
		return {
			ok: true,
			protocol: 'simulate',
			simulated: true,
			jobId: numericJobId,
			jobState: 9,
			jobStateName: IPP_JOB_STATES[9],
			jobStateReasons: ['job-completed-successfully'],
		};
	}
	if (cfg.mode !== 'ipp') {
		throw new Error(`getJobAttributes is only supported in ipp or simulate mode (got "${cfg.mode}").`);
	}
	const opAttrs = [
		encodeAttr(TAG_CHARSET, 'attributes-charset', 'utf-8'),
		encodeAttr(TAG_NATURAL_LANGUAGE, 'attributes-natural-language', 'en'),
		encodeAttr(TAG_URI, 'printer-uri', cfg.uri),
		encodeAttr(TAG_INTEGER, 'job-id', numericJobId),
		encodeAttr(TAG_NAME_WITHOUT_LANG, 'requesting-user-name', 'inkdrop'),
		...encode1setOfKeyword('requested-attributes', [
			'job-id',
			'job-state',
			'job-state-reasons',
			'job-impressions-completed',
		]),
	];
	const res = await sendIppWithFallback(
		cfg.uri,
		{
			operationId: IPP_OP_GET_JOB_ATTRIBUTES,
			requestId: (Math.floor(Date.now()) % 0x7ffffffe) + 1,
			operationAttributes: opAttrs,
		},
		{ timeoutMs: 5000, allowInsecureTls: cfg.allowInsecureTls }
	);
	if (!res.ok) {
		return {
			ok: false,
			protocol: 'ipp',
			jobId: numericJobId,
			statusCode: res.statusCode,
			reason: `IPP Get-Job-Attributes failed with status 0x${res.statusCode.toString(16)}`,
		};
	}
	const j = res.attributes.job || {};
	const jobState = j['job-state'] ?? null;
	const rawReasons = j['job-state-reasons'];
	const jobStateReasons = Array.isArray(rawReasons) ? rawReasons : (rawReasons ? [rawReasons] : []);
	return {
		ok: true,
		protocol: 'ipp',
		jobId: j['job-id'] ?? numericJobId,
		jobState,
		jobStateName: IPP_JOB_STATES[jobState] || 'unknown',
		jobStateReasons,
		impressionsCompleted: j['job-impressions-completed'] ?? null,
	};
}

async function checkEngineReady(engineType = 'document', cfgOverride = null) {
	const key = String(engineType || 'document').trim().toLowerCase();
	if (!ENGINE_TYPES.has(key)) {
		return { ready: false, engine: key, enabled: false, mode: 'unknown', reason: `Unsupported engine: ${key}` };
	}
	const cfg = cfgOverride || getEngineConfig(key);
	if (key === 'document') {
		const res = await checkPrinterReady(cfg);
		return { engine: 'document', enabled: true, ...res };
	}
	if (!cfg.enabled) {
		const flag = key === 'label' ? 'ENABLE_LABEL_PRINTER' : 'ENABLE_PHOTO_PRINTER';
		return {
			engine: key,
			enabled: false,
			ready: false,
			mode: cfg.mode || 'simulate',
			reason: `${key} printer disabled (${flag}=false)`,
		};
	}
	if (cfg.mode === 'simulate') {
		return {
			engine: key,
			enabled: true,
			ready: true,
			mode: 'simulate',
			simulated: true,
			...(key === 'label' ? { dpi: cfg.dpi || 203 } : { sizesSupported: cfg.sizesSupported || ['4x6', '5x7', '6x8'] }),
		};
	}
	if (key === 'label' && cfg.mode === 'zpl') {
		const probe = await probeTcpPort(cfg.ip, cfg.port, 3000);
		return {
			engine: 'label',
			enabled: true,
			ready: probe.ok,
			mode: 'zpl',
			dpi: cfg.dpi || 203,
			reason: probe.ok ? undefined : `Cannot reach ZPL label printer at ${cfg.ip}:${cfg.port} (${probe.error})`,
		};
	}
	if (key === 'photo' && cfg.mode === 'ipp') {
		const res = await checkPrinterReady(cfg);
		return { engine: 'photo', enabled: true, ...res };
	}
	return {
		engine: key,
		enabled: true,
		ready: false,
		mode: cfg.mode,
		reason: `Unsupported ${key} printer mode: ${cfg.mode}`,
	};
}

async function checkAllEnginesReady(configs = getEngineConfigs()) {
	const [document, label, photo] = await Promise.all([
		checkEngineReady('document', configs.document).catch((err) => ({ engine: 'document', enabled: true, ready: false, mode: configs.document?.mode || 'unknown', error: err.message })),
		checkEngineReady('label', configs.label).catch((err) => ({ engine: 'label', enabled: Boolean(configs.label?.enabled), ready: false, mode: configs.label?.mode || 'unknown', error: err.message })),
		checkEngineReady('photo', configs.photo).catch((err) => ({ engine: 'photo', enabled: Boolean(configs.photo?.enabled), ready: false, mode: configs.photo?.mode || 'unknown', error: err.message })),
	]);
	return { document, label, photo };
}

async function sendEngineJob(engineType, payloadBuffer, opts = {}, cfgOverride = null) {
	const key = String(engineType || 'document').trim().toLowerCase();
	if (!ENGINE_TYPES.has(key)) {
		throw new Error(`Unsupported printer engine "${engineType}". Use document, label, or photo.`);
	}
	const cfg = cfgOverride || getEngineConfig(key);
	if (key === 'document') {
		const res = await sendPrintJob(payloadBuffer, opts, cfg);
		return { engine: 'document', ...res };
	}
	if (!cfg.enabled) {
		const flag = key === 'label' ? 'ENABLE_LABEL_PRINTER' : 'ENABLE_PHOTO_PRINTER';
		throw new Error(`${key} printer engine is disabled (${flag}=false).`);
	}
	if (cfg.mode === 'simulate') {
		const simDelayMs = process.env.NODE_ENV === 'test' ? 10 : 600;
		await new Promise((resolve) => setTimeout(resolve, simDelayMs));
		return {
			engine: key,
			protocol: 'simulate',
			simulated: true,
			message: `Sent to simulated ${key} printer`,
			printOptions: opts.printOptions || {},
		};
	}
	if (key === 'label' && cfg.mode === 'zpl') {
		const zplPayload = buildZplLabelPayload(payloadBuffer, {
			dpi: opts.dpi || cfg.dpi || 203,
			widthIn: opts.widthIn || 4,
			heightIn: opts.heightIn || 6,
			copies: opts.printOptions?.copies || 1,
		});
		await sendTcpRaw(cfg.ip, cfg.port, zplPayload, 15000);
		return {
			engine: 'label',
			protocol: 'zpl-9100',
			message: 'Sent to thermal label printer via ZPL/9100',
			bytesSent: zplPayload.length,
			printOptions: opts.printOptions || {},
		};
	}
	if (key === 'photo' && cfg.mode === 'ipp') {
		const res = await sendPrintJob(payloadBuffer, opts, cfg);
		return { engine: 'photo', ...res };
	}
	throw new Error(`Unsupported ${key} printer mode: "${cfg.mode}".`);
}

module.exports = {
	IPP_OP_PRINT_JOB,
	IPP_OP_VALIDATE_JOB,
	IPP_OP_GET_JOB_ATTRIBUTES,
	IPP_OP_GET_PRINTER_ATTRIBUTES,
	IPP_FINISHINGS_NONE,
	IPP_FINISHINGS_STAPLE,
	IPP_MEDIA_TYPE_CARDSTOCK,
	IPP_JOB_STATES,
	TAG_CHARSET,
	TAG_NATURAL_LANGUAGE,
	TAG_URI,
	TAG_KEYWORD,
	TAG_INTEGER,
	TAG_BOOLEAN,
	TAG_ENUM,
	TAG_TEXT_WITHOUT_LANG,
	TAG_MIME_MEDIA_TYPE,
	encodeAttr,
	buildIppRequest,
	parseIppResponse,
	buildPjlJob,
	buildZplLabelPayload,
	buildDocumentJobAttrs,
	mapPrintOptionsToIpp,
	getPrinterConfig,
	getEngineConfigs,
	getEngineConfig,
	checkPrinterReady,
	checkEngineReady,
	checkAllEnginesReady,
	validatePrintJob,
	getJobAttributes,
	sendPrintJob,
	sendEngineJob,
};

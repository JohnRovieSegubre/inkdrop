const fs = require('fs');
const crypto = require('crypto');

function getDiskUsage(targetPath) {
	try {
		if (typeof fs.statfsSync !== 'function') {
			return { freePct: null, freeBytes: null, totalBytes: null };
		}
		const stat = fs.statfsSync(targetPath);
		const totalBytes = Number(stat.blocks) * Number(stat.bsize);
		const freeBytes = Number(stat.bavail) * Number(stat.bsize);
		if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
			return { freePct: null, freeBytes: null, totalBytes: null };
		}
		const freePct = Number(((freeBytes / totalBytes) * 100).toFixed(2));
		return { freePct, freeBytes, totalBytes };
	} catch (_) {
		return { freePct: null, freeBytes: null, totalBytes: null };
	}
}

function signTelemetryPayload(bodyStr, secret) {
	if (!secret) return null;
	const mac = crypto.createHmac('sha256', String(secret)).update(bodyStr).digest('hex');
	return `sha256=${mac}`;
}

async function collectTelemetry({
	checkPrinterReadyFn,
	uploadsDir,
	kioskId = process.env.KIOSK_ID || null,
	venueName = process.env.VENUE_NAME || null,
	lowTonerPct = 15,
	lowDiskPct = 10,
} = {}) {
	let printer;
	try {
		printer = await checkPrinterReadyFn();
	} catch (err) {
		printer = { ready: false, mode: 'unknown', error: err.message, reasons: [], fatalReasons: [] };
	}

	const disk = getDiskUsage(uploadsDir || process.cwd());
	const alerts = [];
	const reasons = Array.isArray(printer?.reasons) ? printer.reasons.map(String) : [];
	const fatalReasons = Array.isArray(printer?.fatalReasons) ? printer.fatalReasons.map(String) : [];
	const markers = Array.isArray(printer?.markers) ? printer.markers : [];

	if (!printer?.ready || printer?.state === 5) {
		alerts.push({
			code: 'printer_offline',
			severity: 'critical',
			message: printer?.error || printer?.reason || 'Printer is not ready or stopped.',
		});
	}

	const hasJam = reasons.some((r) => /jam/i.test(r)) || fatalReasons.some((r) => /jam/i.test(r));
	if (hasJam) {
		alerts.push({
			code: 'printer_jam',
			severity: 'critical',
			message: 'Printer reported a media jam.',
		});
	}

	const lowMarkers = markers.filter((m) => typeof m.level === 'number' && m.level >= 0 && m.level <= lowTonerPct);
	const reasonLowToner = reasons.some((r) => /(toner-low|toner-empty|marker-supply-low|marker-supply-empty)/i.test(r));
	if (lowMarkers.length > 0 || reasonLowToner) {
		alerts.push({
			code: 'low_toner',
			severity: lowMarkers.some((m) => m.level <= 5) ? 'critical' : 'warning',
			message: lowMarkers.length > 0
				? `Low supply detected: ${lowMarkers.map((m) => `${m.name || 'marker'}=${m.level}%`).join(', ')}`
				: 'Printer reported low toner/supply state reason.',
		});
	}

	if (typeof disk.freePct === 'number' && disk.freePct <= lowDiskPct) {
		alerts.push({
			code: 'low_disk',
			severity: disk.freePct <= 5 ? 'critical' : 'warning',
			message: `Low disk space: ${disk.freePct}% free.`,
		});
	}

	return {
		ts: new Date().toISOString(),
		kioskId: kioskId ? String(kioskId).trim() : null,
		venueName: venueName ? String(venueName).trim() : null,
		status: alerts.length > 0 ? 'degraded' : 'ok',
		alerts,
		uptimeSec: Math.round(process.uptime()),
		disk,
		printer: {
			ready: Boolean(printer?.ready),
			mode: printer?.mode || 'unknown',
			state: printer?.state ?? null,
			reasons,
			fatalReasons,
			markers,
			minMarkerLevel: typeof printer?.minMarkerLevel === 'number' ? printer.minMarkerLevel : null,
		},
	};
}

function createHeartbeatDispatcher({
	webhookUrl = '',
	webhookSecret = '',
	debounceMs = 15 * 60 * 1000,
	timeoutMs = 10000,
	fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
	let lastSentAt = 0;
	let lastAlertKey = null;

	async function dispatch(snapshot, { nowMs = Date.now(), force = false } = {}) {
		const url = String(webhookUrl || '').trim();
		if (!url) {
			return { sent: false, reason: 'disabled' };
		}
		const alertKey = (snapshot.alerts || []).map((a) => `${a.code}:${a.severity}`).sort().join('|');
		const stateChanged = lastAlertKey !== null && alertKey !== lastAlertKey;
		if (!force && !stateChanged && lastSentAt > 0 && nowMs - lastSentAt < debounceMs) {
			return { sent: false, reason: 'debounced', alertKey };
		}

		const bodyStr = JSON.stringify(snapshot);
		const headers = {
			'Content-Type': 'application/json',
			'X-InkDrop-Timestamp': String(Math.floor(nowMs / 1000)),
		};
		const sig = signTelemetryPayload(bodyStr, webhookSecret);
		if (sig) {
			headers['X-InkDrop-Signature-256'] = sig;
		}

		try {
			const signal = (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
				? AbortSignal.timeout(timeoutMs)
				: undefined;
			const resp = await fetchImpl(url, {
				method: 'POST',
				headers,
				body: bodyStr,
				...(signal ? { signal } : {}),
			});
			lastSentAt = nowMs;
			lastAlertKey = alertKey;
			return { sent: true, status: resp.status, ok: resp.ok, alertKey, signed: Boolean(sig) };
		} catch (err) {
			if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
				return { sent: false, reason: 'timeout', error: err.message };
			}
			return { sent: false, reason: 'network_error', error: err.message };
		}
	}

	return { dispatch };
}

module.exports = {
	getDiskUsage,
	signTelemetryPayload,
	collectTelemetry,
	createHeartbeatDispatcher,
};

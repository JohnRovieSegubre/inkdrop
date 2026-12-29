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

function evaluateEngineSnapshot(name, rawPrinter, { lowTonerPct = 15, isPrimary = false } = {}) {
	const enabled = rawPrinter?.enabled !== false;
	const reasons = Array.isArray(rawPrinter?.reasons) ? rawPrinter.reasons.map(String) : [];
	const fatalReasons = Array.isArray(rawPrinter?.fatalReasons) ? rawPrinter.fatalReasons.map(String) : [];
	const markers = Array.isArray(rawPrinter?.markers) ? rawPrinter.markers : [];
	const alerts = [];

	if (!enabled) {
		return {
			engine: name,
			enabled: false,
			ready: false,
			degraded: false,
			mode: rawPrinter?.mode || 'disabled',
			state: null,
			reasons,
			fatalReasons,
			markers,
			minMarkerLevel: null,
			alerts,
		};
	}

	if (!rawPrinter?.ready || rawPrinter?.state === 5) {
		alerts.push({
			code: isPrimary ? 'printer_offline' : `${name}_offline`,
			engine: name,
			severity: isPrimary ? 'critical' : 'warning',
			message: rawPrinter?.error || rawPrinter?.reason || `${name} printer is not ready or stopped.`,
		});
	}

	const hasJam = reasons.some((r) => /jam/i.test(r)) || fatalReasons.some((r) => /jam/i.test(r));
	if (hasJam) {
		alerts.push({
			code: isPrimary ? 'printer_jam' : `${name}_jam`,
			engine: name,
			severity: isPrimary ? 'critical' : 'warning',
			message: `${name} printer reported a media jam.`,
		});
	}

	const lowMarkers = markers.filter((m) => typeof m.level === 'number' && m.level >= 0 && m.level <= lowTonerPct);
	const reasonLowToner = reasons.some((r) => /(toner-low|toner-empty|media-empty|marker-supply-low|marker-supply-empty)/i.test(r));
	if (lowMarkers.length > 0 || reasonLowToner) {
		alerts.push({
			code: isPrimary ? 'low_toner' : `${name}_low_supply`,
			engine: name,
			severity: lowMarkers.some((m) => m.level <= 5) ? (isPrimary ? 'critical' : 'warning') : 'warning',
			message: lowMarkers.length > 0
				? `Low supply on ${name}: ${lowMarkers.map((m) => `${m.name || 'marker'}=${m.level}%`).join(', ')}`
				: `${name} printer reported low/empty supply state reason.`,
		});
	}

	return {
		engine: name,
		enabled: true,
		ready: Boolean(rawPrinter?.ready),
		degraded: alerts.length > 0,
		mode: rawPrinter?.mode || 'unknown',
		state: rawPrinter?.state ?? null,
		reasons,
		fatalReasons,
		markers,
		minMarkerLevel: typeof rawPrinter?.minMarkerLevel === 'number' ? rawPrinter.minMarkerLevel : null,
		alerts,
	};
}

async function collectTelemetry({
	checkPrinterReadyFn,
	checkAllEnginesReadyFn,
	uploadsDir,
	lowTonerPct = 15,
	lowDiskPct = 10,
} = {}) {
	let rawEngines;
	if (typeof checkAllEnginesReadyFn === 'function') {
		try {
			rawEngines = await checkAllEnginesReadyFn();
		} catch (err) {
			rawEngines = {
				document: { enabled: true, ready: false, mode: 'unknown', error: err.message, reasons: [], fatalReasons: [] },
				label: { enabled: false, ready: false, mode: 'disabled', reasons: [], fatalReasons: [] },
				photo: { enabled: false, ready: false, mode: 'disabled', reasons: [], fatalReasons: [] },
			};
		}
	} else {
		let printer;
		try {
			printer = await checkPrinterReadyFn();
		} catch (err) {
			printer = { ready: false, mode: 'unknown', error: err.message, reasons: [], fatalReasons: [] };
		}
		rawEngines = {
			document: { enabled: true, ...printer },
			label: { enabled: false, ready: false, mode: 'disabled', reasons: [], fatalReasons: [] },
			photo: { enabled: false, ready: false, mode: 'disabled', reasons: [], fatalReasons: [] },
		};
	}

	const docSnap = evaluateEngineSnapshot('document', rawEngines.document, { lowTonerPct, isPrimary: true });
	const labelSnap = evaluateEngineSnapshot('label', rawEngines.label, { lowTonerPct, isPrimary: false });
	const photoSnap = evaluateEngineSnapshot('photo', rawEngines.photo, { lowTonerPct, isPrimary: false });

	const disk = getDiskUsage(uploadsDir || process.cwd());
	const alerts = [...docSnap.alerts, ...labelSnap.alerts, ...photoSnap.alerts];
	if (typeof disk.freePct === 'number' && disk.freePct <= lowDiskPct) {
		alerts.push({
			code: 'low_disk',
			severity: disk.freePct <= 5 ? 'critical' : 'warning',
			message: `Low disk space: ${disk.freePct}% free.`,
		});
	}

	const degradedEngines = [docSnap, labelSnap, photoSnap]
		.filter((e) => e.enabled && e.degraded)
		.map((e) => e.engine);
	const primaryOrDiskDegraded = docSnap.alerts.length > 0
		|| alerts.some((a) => a.code === 'low_disk');

	return {
		ts: new Date().toISOString(),
		status: primaryOrDiskDegraded ? 'degraded' : 'ok',
		alerts,
		degradedEngines,
		uptimeSec: Math.round(process.uptime()),
		disk,
		printer: {
			ready: docSnap.ready,
			mode: docSnap.mode,
			state: docSnap.state,
			reasons: docSnap.reasons,
			fatalReasons: docSnap.fatalReasons,
			markers: docSnap.markers,
			minMarkerLevel: docSnap.minMarkerLevel,
		},
		engines: {
			document: docSnap,
			label: labelSnap,
			photo: photoSnap,
		},
	};
}

function createHeartbeatDispatcher({
	webhookUrl = '',
	webhookSecret = '',
	debounceMs = 15 * 60 * 1000,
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
			const resp = await fetchImpl(url, {
				method: 'POST',
				headers,
				body: bodyStr,
			});
			lastSentAt = nowMs;
			lastAlertKey = alertKey;
			return { sent: true, status: resp.status, ok: resp.ok, alertKey, signed: Boolean(sig) };
		} catch (err) {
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

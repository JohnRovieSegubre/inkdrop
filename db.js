const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const STALE_PRINT_LOCK_MS = 5 * 60 * 1000;

function createStore({ dbPath, legacyJsonPath = null } = {}) {
	const resolvedDbPath = path.resolve(dbPath || path.join(__dirname, 'inkdrop.sqlite'));
	const dir = path.dirname(resolvedDbPath);
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

	const db = new DatabaseSync(resolvedDbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA busy_timeout = 5000;

		CREATE TABLE IF NOT EXISTS jobs (
			print_code TEXT PRIMARY KEY,
			filename TEXT NOT NULL,
			original_name TEXT NOT NULL,
			num_pages INTEGER NOT NULL,
			is_image INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			paid INTEGER NOT NULL DEFAULT 0,
			payment_authorized INTEGER NOT NULL DEFAULT 0,
			printed INTEGER NOT NULL DEFAULT 0,
			printing_lock_at INTEGER,
			paid_at INTEGER,
			payment_intent_id TEXT,
			payment_reference TEXT,
			pi_attempt INTEGER NOT NULL DEFAULT 0,
			expired_unprinted INTEGER NOT NULL DEFAULT 0,
			preauth_voided_at INTEGER,
			last_payment_event TEXT,
			print_options_json TEXT,
			amount_breakdown_json TEXT,
			voucher_code TEXT,
			preview_token TEXT,
			tier1_edits_json TEXT,
			preferred_options_json TEXT,
			capture_pending INTEGER NOT NULL DEFAULT 0,
			printed_at INTEGER,
			last_capture_error TEXT,
			voucher_reservation_ref TEXT
		);

		CREATE TABLE IF NOT EXISTS stripe_events (
			event_id TEXT PRIMARY KEY,
			event_type TEXT NOT NULL,
			payment_intent_id TEXT,
			processed_at INTEGER NOT NULL
		);

		CREATE TABLE IF NOT EXISTS deletion_audit (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			ts TEXT NOT NULL,
			reason TEXT NOT NULL,
			bytes INTEGER,
			age_minutes INTEGER
		);

		CREATE TABLE IF NOT EXISTS redeemed_vouchers (
			code TEXT PRIMARY KEY,
			redeemed_at INTEGER NOT NULL,
			discount_cents INTEGER NOT NULL DEFAULT 0,
			payment_reference TEXT
		);
	`);

	let lastLegacyMtimeMs = 0;

	try { db.exec('ALTER TABLE jobs ADD COLUMN preview_token TEXT'); } catch (_) {}
	try { db.exec('ALTER TABLE jobs ADD COLUMN tier1_edits_json TEXT'); } catch (_) {}
	try { db.exec('ALTER TABLE jobs ADD COLUMN preferred_options_json TEXT'); } catch (_) {}
	try { db.exec('ALTER TABLE jobs ADD COLUMN capture_pending INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
	try { db.exec('ALTER TABLE jobs ADD COLUMN printed_at INTEGER'); } catch (_) {}
	try { db.exec('ALTER TABLE jobs ADD COLUMN last_capture_error TEXT'); } catch (_) {}
	try { db.exec('ALTER TABLE jobs ADD COLUMN voucher_reservation_ref TEXT'); } catch (_) {}

	function rowToJob(row) {
		if (!row) return null;
		const job = {
			filename: row.filename,
			originalName: row.original_name,
			numPages: row.num_pages,
			isImage: Boolean(row.is_image),
			createdAt: row.created_at,
		};
		if (row.paid) job.paid = true;
		if (row.payment_authorized) job.paymentAuthorized = true;
		if (row.printed) job.printed = true;
		if (row.paid_at !== null && row.paid_at !== undefined) job.paidAt = row.paid_at;
		if (row.payment_intent_id) job.paymentIntentId = row.payment_intent_id;
		if (row.payment_reference) job.paymentReference = row.payment_reference;
		if (row.pi_attempt) job.piAttempt = row.pi_attempt;
		if (row.expired_unprinted) job.expiredUnprinted = true;
		if (row.preauth_voided_at !== null && row.preauth_voided_at !== undefined) job.preauthVoidedAt = row.preauth_voided_at;
		if (row.last_payment_event) job.lastPaymentEvent = row.last_payment_event;
		if (row.print_options_json) {
			try { job.printOptions = JSON.parse(row.print_options_json); } catch (_) {}
		}
		if (row.amount_breakdown_json) {
			try { job.amountBreakdown = JSON.parse(row.amount_breakdown_json); } catch (_) {}
		}
		if (row.voucher_code) job.voucherCode = row.voucher_code;
		if (row.preview_token) job.previewToken = row.preview_token;
		if (row.tier1_edits_json) {
			try { job.tier1Edits = JSON.parse(row.tier1_edits_json); } catch (_) {}
		}
		if (row.preferred_options_json) {
			try { job.preferredOptions = JSON.parse(row.preferred_options_json); } catch (_) {}
		}
		if (row.capture_pending) job.capturePending = true;
		if (row.printed_at !== null && row.printed_at !== undefined) job.printedAt = row.printed_at;
		if (row.last_capture_error) job.lastCaptureError = row.last_capture_error;
		if (row.voucher_reservation_ref) job.voucherReservationRef = row.voucher_reservation_ref;
		return job;
	}

	const upsertJobStmt = db.prepare(`
		INSERT INTO jobs (
			print_code, filename, original_name, num_pages, is_image, created_at,
			paid, payment_authorized, printed, paid_at, payment_intent_id,
			payment_reference, pi_attempt, expired_unprinted, preauth_voided_at,
			last_payment_event, print_options_json, amount_breakdown_json, voucher_code,
			preview_token, tier1_edits_json, preferred_options_json,
			capture_pending, printed_at, last_capture_error, voucher_reservation_ref
		) VALUES (
			?, ?, ?, ?, ?, ?,
			?, ?, ?, ?, ?,
			?, ?, ?, ?,
			?, ?, ?, ?,
			?, ?, ?,
			?, ?, ?, ?
		)
		ON CONFLICT(print_code) DO UPDATE SET
			filename = excluded.filename,
			original_name = excluded.original_name,
			num_pages = excluded.num_pages,
			is_image = excluded.is_image,
			created_at = excluded.created_at,
			paid = excluded.paid,
			payment_authorized = excluded.payment_authorized,
			printed = excluded.printed,
			paid_at = excluded.paid_at,
			payment_intent_id = excluded.payment_intent_id,
			payment_reference = excluded.payment_reference,
			pi_attempt = excluded.pi_attempt,
			expired_unprinted = excluded.expired_unprinted,
			preauth_voided_at = excluded.preauth_voided_at,
			last_payment_event = excluded.last_payment_event,
			print_options_json = excluded.print_options_json,
			amount_breakdown_json = excluded.amount_breakdown_json,
			voucher_code = excluded.voucher_code,
			preview_token = excluded.preview_token,
			tier1_edits_json = excluded.tier1_edits_json,
			preferred_options_json = excluded.preferred_options_json,
			capture_pending = excluded.capture_pending,
			printed_at = excluded.printed_at,
			last_capture_error = excluded.last_capture_error,
			voucher_reservation_ref = excluded.voucher_reservation_ref
	`);

	function upsertJob(code, job) {
		upsertJobStmt.run(
			String(code),
			String(job.filename || ''),
			String(job.originalName || 'document.pdf'),
			Number(job.numPages) || 1,
			job.isImage ? 1 : 0,
			typeof job.createdAt === 'number' ? job.createdAt : Date.now(),
			job.paid ? 1 : 0,
			job.paymentAuthorized ? 1 : 0,
			job.printed ? 1 : 0,
			typeof job.paidAt === 'number' ? job.paidAt : null,
			job.paymentIntentId ? String(job.paymentIntentId) : null,
			job.paymentReference ? String(job.paymentReference) : null,
			Number.isInteger(job.piAttempt) ? job.piAttempt : 0,
			job.expiredUnprinted ? 1 : 0,
			typeof job.preauthVoidedAt === 'number' ? job.preauthVoidedAt : null,
			job.lastPaymentEvent ? String(job.lastPaymentEvent) : null,
			job.printOptions ? JSON.stringify(job.printOptions) : null,
			job.amountBreakdown ? JSON.stringify(job.amountBreakdown) : null,
			job.voucherCode ? String(job.voucherCode) : null,
			job.previewToken ? String(job.previewToken) : null,
			job.tier1Edits ? JSON.stringify(job.tier1Edits) : null,
			job.preferredOptions ? JSON.stringify(job.preferredOptions) : null,
			job.capturePending ? 1 : 0,
			typeof job.printedAt === 'number' ? job.printedAt : null,
			job.lastCaptureError ? String(job.lastCaptureError) : null,
			job.voucherReservationRef ? String(job.voucherReservationRef) : null
		);
	}

	function syncLegacyJsonIfModified() {
		if (!legacyJsonPath || !fs.existsSync(legacyJsonPath)) return false;
		try {
			const stat = fs.statSync(legacyJsonPath);
			if (stat.mtimeMs <= lastLegacyMtimeMs) return false;
			const raw = fs.readFileSync(legacyJsonPath, 'utf8').trim();
			const parsed = raw ? JSON.parse(raw) : {};
			if (parsed && typeof parsed === 'object') {
				db.exec('BEGIN IMMEDIATE');
				try {
					const incomingCodes = new Set(Object.keys(parsed));
					const existingRows = db.prepare('SELECT print_code FROM jobs').all();
					const delStmt = db.prepare('DELETE FROM jobs WHERE print_code = ?');
					for (const r of existingRows) {
						if (!incomingCodes.has(r.print_code)) delStmt.run(r.print_code);
					}
					for (const [code, job] of Object.entries(parsed)) {
						if (job && typeof job === 'object') upsertJob(code, job);
					}
					db.exec('COMMIT');
				} catch (err) {
					db.exec('ROLLBACK');
					throw err;
				}
			}
			lastLegacyMtimeMs = stat.mtimeMs;
			return true;
		} catch (err) {
			console.warn('Legacy print_codes.json sync warning:', err.message);
			return false;
		}
	}

	function mirrorLegacyJson(codesMap) {
		if (!legacyJsonPath) return;
		try {
			const tmp = `${legacyJsonPath}.${process.pid}.${Date.now()}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(codesMap, null, 2), 'utf8');
			fs.renameSync(tmp, legacyJsonPath);
			lastLegacyMtimeMs = fs.statSync(legacyJsonPath).mtimeMs;
		} catch (_) {
			// Best-effort mirror when legacy path is configured
		}
	}

	function readAllJobs() {
		syncLegacyJsonIfModified();
		const rows = db.prepare('SELECT * FROM jobs').all();
		const map = {};
		for (const row of rows) {
			map[row.print_code] = rowToJob(row);
		}
		return map;
	}

	function writeAllJobs(codesMap) {
		const nextCodes = new Set(Object.keys(codesMap || {}));
		db.exec('BEGIN IMMEDIATE');
		try {
			const existingRows = db.prepare('SELECT print_code FROM jobs').all();
			const delStmt = db.prepare('DELETE FROM jobs WHERE print_code = ?');
			for (const r of existingRows) {
				if (!nextCodes.has(r.print_code)) delStmt.run(r.print_code);
			}
			for (const [code, job] of Object.entries(codesMap || {})) {
				if (job && typeof job === 'object') upsertJob(code, job);
			}
			db.exec('COMMIT');
		} catch (err) {
			db.exec('ROLLBACK');
			throw err;
		}
		mirrorLegacyJson(codesMap || {});
	}

	function acquirePrintLock(code, nowMs = Date.now(), staleMs = STALE_PRINT_LOCK_MS) {
		syncLegacyJsonIfModified();
		const staleCutoff = nowMs - staleMs;
		const res = db.prepare(`
			UPDATE jobs
			SET printing_lock_at = ?
			WHERE print_code = ? AND (printing_lock_at IS NULL OR printing_lock_at < ?)
		`).run(nowMs, String(code), staleCutoff);
		return res.changes > 0;
	}

	function releasePrintLock(code) {
		db.prepare('UPDATE jobs SET printing_lock_at = NULL WHERE print_code = ?').run(String(code));
	}

	function isPrintLocked(code, nowMs = Date.now(), staleMs = STALE_PRINT_LOCK_MS) {
		const row = db.prepare('SELECT printing_lock_at FROM jobs WHERE print_code = ?').get(String(code));
		if (!row || row.printing_lock_at === null || row.printing_lock_at === undefined) return false;
		return nowMs - row.printing_lock_at < staleMs;
	}

	function recordStripeEventIfNew(eventId, eventType, paymentIntentId = null) {
		if (!eventId) return true;
		const res = db.prepare(`
			INSERT OR IGNORE INTO stripe_events (event_id, event_type, payment_intent_id, processed_at)
			VALUES (?, ?, ?, ?)
		`).run(String(eventId), String(eventType || 'unknown'), paymentIntentId ? String(paymentIntentId) : null, Date.now());
		return res.changes > 0;
	}

	function hasStripeEvent(eventId) {
		const row = db.prepare('SELECT event_id FROM stripe_events WHERE event_id = ?').get(String(eventId));
		return Boolean(row);
	}

	function recordDeletionAuditRow(reason, meta = {}) {
		const ts = new Date().toISOString();
		const bytes = typeof meta.bytes === 'number' ? meta.bytes : null;
		const ageMinutes = typeof meta.ageMinutes === 'number' ? meta.ageMinutes : null;
		db.prepare(`
			INSERT INTO deletion_audit (ts, reason, bytes, age_minutes)
			VALUES (?, ?, ?, ?)
		`).run(ts, String(reason || 'unknown'), bytes, ageMinutes);
	}

	function getDeletionAuditSummary() {
		const rows = db.prepare('SELECT reason, COUNT(*) AS cnt FROM deletion_audit GROUP BY reason').all();
		let total = 0;
		const byReason = {};
		for (const r of rows) {
			byReason[r.reason] = Number(r.cnt) || 0;
			total += Number(r.cnt) || 0;
		}
		return { total, byReason };
	}

	function isVoucherRedeemed(code) {
		const normalized = String(code || '').trim().toUpperCase();
		if (!normalized) return false;
		const row = db.prepare('SELECT code FROM redeemed_vouchers WHERE code = ?').get(normalized);
		return Boolean(row);
	}

	function redeemVoucher(code, { discountCents = 0, paymentReference = null } = {}) {
		const normalized = String(code || '').trim().toUpperCase();
		if (!normalized) return false;
		const res = db.prepare(`
			INSERT OR IGNORE INTO redeemed_vouchers (code, redeemed_at, discount_cents, payment_reference)
			VALUES (?, ?, ?, ?)
		`).run(normalized, Date.now(), Number(discountCents) || 0, paymentReference ? String(paymentReference) : null);
		return res.changes > 0;
	}

	function finalizeVoucherPaymentRef(code, { expectedRef, paymentReference, discountCents } = {}) {
		const normalized = String(code || '').trim().toUpperCase();
		if (!normalized || !paymentReference) return false;
		const stmt = expectedRef
			? db.prepare(`UPDATE redeemed_vouchers SET payment_reference = ?, discount_cents = COALESCE(?, discount_cents) WHERE code = ? AND payment_reference = ?`)
			: db.prepare(`UPDATE redeemed_vouchers SET payment_reference = ?, discount_cents = COALESCE(?, discount_cents) WHERE code = ?`);
		const res = expectedRef
			? stmt.run(String(paymentReference), discountCents != null ? Number(discountCents) : null, normalized, String(expectedRef))
			: stmt.run(String(paymentReference), discountCents != null ? Number(discountCents) : null, normalized);
		return res.changes > 0;
	}

	function releaseVoucherReservation(code, expectedRef) {
		const normalized = String(code || '').trim().toUpperCase();
		if (!normalized || !expectedRef) return false;
		const res = db.prepare(`DELETE FROM redeemed_vouchers WHERE code = ? AND payment_reference = ?`).run(normalized, String(expectedRef));
		return res.changes > 0;
	}

	function getJournalMode() {
		const row = db.prepare('PRAGMA journal_mode').get();
		return row ? String(row.journal_mode || '').toLowerCase() : null;
	}

	function close() {
		try { db.close(); } catch (_) {}
	}

	// Perform initial migration from existing print_codes.json on startup
	syncLegacyJsonIfModified();

	return {
		db,
		dbPath: resolvedDbPath,
		readAllJobs,
		writeAllJobs,
		upsertJob,
		acquirePrintLock,
		releasePrintLock,
		isPrintLocked,
		recordStripeEventIfNew,
		hasStripeEvent,
		recordDeletionAuditRow,
		getDeletionAuditSummary,
		isVoucherRedeemed,
		redeemVoucher,
		finalizeVoucherPaymentRef,
		releaseVoucherReservation,
		getJournalMode,
		syncLegacyJsonIfModified,
		close,
	};
}

module.exports = { createStore, STALE_PRINT_LOCK_MS };

'use strict';

// Simple in-memory sliding-window rate limiters (per IP).
// Owned by: inkdrop-qa-ops

const RATE_WINDOW_MS = 5 * 60 * 1000;

function createRateLimiter(maxHits, windowMs = RATE_WINDOW_MS) {
	const hitsMap = new Map();
	return {
		prune() {
			const now = Date.now();
			for (const [ip, hits] of hitsMap.entries()) {
				const recent = hits.filter((ts) => now - ts < windowMs);
				if (recent.length === 0) hitsMap.delete(ip);
				else hitsMap.set(ip, recent);
			}
		},
		isLimited(ip) {
			const now = Date.now();
			const recent = (hitsMap.get(ip) || []).filter((ts) => now - ts < windowMs);
			if (recent.length === 0) hitsMap.delete(ip);
			else hitsMap.set(ip, recent);
			return recent.length >= maxHits;
		},
		record(ip) {
			const now = Date.now();
			const recent = (hitsMap.get(ip) || []).filter((ts) => now - ts < windowMs);
			recent.push(now);
			hitsMap.set(ip, recent);
		},
	};
}

module.exports = {
	RATE_WINDOW_MS,
	createRateLimiter,
};

'use strict';

const crypto = require('node:crypto');

// Security headers & auth middleware scaffold.
// Owned by: inkdrop-qa-ops

function timingSafeSecretMatch(expected, provided) {
	if (!expected || !provided) return false;
	const a = Buffer.from(String(expected), 'utf8');
	const b = Buffer.from(String(provided), 'utf8');
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

function isLoopbackAddress(addr) {
	const ip = String(addr || '').trim();
	return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function requireAdminOrLocalhost(req, res, next) {
	res.setHeader('Cache-Control', 'no-store');
	const configuredKey = String(process.env.ADMIN_API_KEY || '').trim();
	if (configuredKey) {
		const authHeader = String(req.headers.authorization || '');
		const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
		const headerKey = String(req.headers['x-admin-api-key'] || '').trim();
		const provided = bearer || headerKey;
		if (timingSafeSecretMatch(configuredKey, provided)) {
			return next();
		}
		return res.status(401).json({ error: 'Unauthorized: valid ADMIN_API_KEY required.' });
	}
	if (req.headers['x-forwarded-for']) {
		return res.status(403).json({ error: 'Forbidden: admin endpoints require ADMIN_API_KEY behind a proxy.' });
	}
	const remote = req.socket?.remoteAddress || req.ip || '';
	if (isLoopbackAddress(remote)) {
		return next();
	}
	return res.status(403).json({ error: 'Forbidden: admin endpoint restricted to localhost when ADMIN_API_KEY is unset.' });
}

function securityHeadersMiddleware(req, res, next) {
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('X-Frame-Options', 'DENY');
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader(
		'Content-Security-Policy',
		[
			"default-src 'self'",
			"script-src 'self' 'unsafe-inline' https://js.stripe.com",
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' data: blob:",
			"connect-src 'self' https://api.stripe.com",
			"frame-src https://js.stripe.com https://hooks.stripe.com",
			"object-src 'none'",
			"base-uri 'self'",
			"frame-ancestors 'none'",
		].join('; ')
	);
	next();
}

module.exports = {
	securityHeadersMiddleware,
	requireAdminOrLocalhost,
	isLoopbackAddress,
};

'use strict';

// Security headers & auth middleware scaffold.
// Owned by: inkdrop-qa-ops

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
};

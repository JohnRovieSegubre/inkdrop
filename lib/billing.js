'use strict';

// Pure, zero-I/O billing, pricing, voucher, and tax helpers.
// Owned by: inkdrop-finance-legal (keep strictly free of Express, Stripe, and SQLite I/O).

function parsePromoVouchers(raw) {
	const map = new Map();
	const text = String(raw || '').trim();
	if (!text) return map;
	if (text.startsWith('{')) {
		try {
			const obj = JSON.parse(text);
			for (const [k, v] of Object.entries(obj)) {
				const code = String(k || '').trim().toUpperCase();
				if (!/^[A-Z0-9_-]{3,32}$/.test(code)) continue;
				if (v && typeof v === 'object') {
					if (v.type === 'percent' && Number(v.pct) > 0) map.set(code, { code, type: 'percent', value: Math.min(100, Number(v.pct)) });
					else if (v.type === 'fixed' && Number(v.cents) > 0) map.set(code, { code, type: 'fixed', value: Math.round(Number(v.cents)) });
				}
			}
			return map;
		} catch (_) { return map; }
	}
	for (const pair of text.split(',')) {
		const [rawCode, rawVal] = pair.split(':').map((s) => String(s || '').trim());
		const code = rawCode.toUpperCase();
		if (!/^[A-Z0-9_-]{3,32}$/.test(code) || !rawVal) continue;
		if (rawVal.endsWith('%')) {
			const pct = parseFloat(rawVal.slice(0, -1));
			if (Number.isFinite(pct) && pct > 0) map.set(code, { code, type: 'percent', value: Math.min(100, pct) });
		} else {
			const cents = parseInt(rawVal, 10);
			if (Number.isFinite(cents) && cents > 0) map.set(code, { code, type: 'fixed', value: cents });
		}
	}
	return map;
}

// short human-readable receipt reference from a PaymentIntent ID
function formatPaymentReference(piId) {
	const cleaned = String(piId || '').replace(/[^a-zA-Z0-9]/g, '');
	if (!cleaned) return null;
	return cleaned.slice(-6).toUpperCase();
}

function calculateAmountCents({ numPages, copies, isColor, paperSize, isDuplex, voucher = null }, config) {
	const {
		pricing,
		minChargeCents,
		taxRateBps,
		taxLabel,
		taxInclusive,
	} = config;

	const effectiveDuplex = Boolean(isDuplex) && numPages > 1;
	const firstPagePrice = isColor ? pricing.firstPageColor : pricing.firstPageBw;
	const extraPagePrice = isColor ? pricing.color : pricing.bw;
	let pricePerCopy = firstPagePrice + Math.max(0, numPages - 1) * extraPagePrice;
	if (paperSize === 'legal') pricePerCopy *= pricing.legalMultiplier;
	if (effectiveDuplex) pricePerCopy *= pricing.duplexDiscount;
	const rawBaseCents = Math.max(Math.round(pricePerCopy * copies), minChargeCents);

	let discountCents = 0;
	if (voucher && voucher.type === 'percent') {
		discountCents = Math.min(rawBaseCents, Math.round((rawBaseCents * Number(voucher.value || 0)) / 100));
	} else if (voucher && voucher.type === 'fixed') {
		discountCents = Math.min(rawBaseCents, Math.round(Number(voucher.value || 0)));
	}
	const baseSubtotalCents = Math.max(0, rawBaseCents - discountCents);

	let subtotalCents = baseSubtotalCents;
	let taxCents = 0;
	let totalCents = baseSubtotalCents;

	if (baseSubtotalCents > 0 && taxRateBps > 0) {
		if (taxInclusive) {
			totalCents = baseSubtotalCents;
			taxCents = Math.round((totalCents * taxRateBps) / (10000 + taxRateBps));
			subtotalCents = totalCents - taxCents;
		} else {
			subtotalCents = baseSubtotalCents;
			taxCents = Math.round((subtotalCents * taxRateBps) / 10000);
			totalCents = subtotalCents + taxCents;
		}
	}

	// Auto-waive 1-49c CAD remainder when a partial promo voucher drops the total below Stripe's 50c floor
	let remainderWaivedCents = 0;
	if (voucher && totalCents > 0 && totalCents < 50) {
		remainderWaivedCents = totalCents;
		subtotalCents = 0;
		taxCents = 0;
		totalCents = 0;
	}

	return {
		rawSubtotalCents: rawBaseCents,
		discountCents,
		remainderWaivedCents,
		freeVoucher: Boolean(voucher && totalCents === 0),
		subtotalCents,
		taxCents,
		totalCents,
		finalAmountInCents: totalCents,
		effectiveDuplex,
		taxRateBps,
		taxLabel,
		taxInclusive,
		voucherCode: voucher ? voucher.code : null,
	};
}

// Default multi-module SKU catalog (CAD cents, modeled estimates — confirm final prices & tax treatment with CPA)
const SKU_CATALOG = Object.freeze({
	doc_standard: Object.freeze({ sku: 'doc_standard', engine: 'document', label: 'Standard Document Print', unitPriceCents: 109, cogsCents: 4 }),
	cardstock: Object.freeze({ sku: 'cardstock', engine: 'document', label: 'Heavy Cardstock Add-On (per sheet)', unitPriceCents: 75, cogsCents: 18 }),
	staple: Object.freeze({ sku: 'staple', engine: 'document', label: 'Corner Staple Add-On (per copy)', unitPriceCents: 50, cogsCents: 2 }),
	label_4x6: Object.freeze({ sku: 'label_4x6', engine: 'label', label: '4x6 Thermal Shipping Label', unitPriceCents: 199, cogsCents: 6 }),
	photo_4x6: Object.freeze({ sku: 'photo_4x6', engine: 'photo', label: '4x6 Glossy Photo Print', unitPriceCents: 149, cogsCents: 29 }),
	photo_5x7: Object.freeze({ sku: 'photo_5x7', engine: 'photo', label: '5x7 Glossy Photo Print', unitPriceCents: 299, cogsCents: 59 }),
	photo_6x8: Object.freeze({ sku: 'photo_6x8', engine: 'photo', label: '6x8 Glossy Photo Print', unitPriceCents: 499, cogsCents: 59 }),
	passport_id: Object.freeze({ sku: 'passport_id', engine: 'photo', label: 'Passport / ID Photo Sheet', unitPriceCents: 1499, cogsCents: 29 }),
	scan_page: Object.freeze({ sku: 'scan_page', engine: 'document', label: 'Document Scan (per page)', unitPriceCents: 50, cogsCents: 1 }),
});

function estimateSkuCogsCents(sku, units = 1, catalog = SKU_CATALOG) {
	const entry = catalog[String(sku || '').trim().toLowerCase()];
	if (!entry) return 0;
	const qty = Math.max(0, Math.floor(Number(units) || 0));
	return qty * entry.cogsCents;
}

function applyVoucherAndTax(rawBaseCents, voucher, config) {
	const {
		taxRateBps = 0,
		taxLabel = 'GST',
		taxInclusive = false,
	} = config || {};

	let discountCents = 0;
	if (voucher && voucher.type === 'percent') {
		discountCents = Math.min(rawBaseCents, Math.round((rawBaseCents * Number(voucher.value || 0)) / 100));
	} else if (voucher && voucher.type === 'fixed') {
		discountCents = Math.min(rawBaseCents, Math.round(Number(voucher.value || 0)));
	}
	const baseSubtotalCents = Math.max(0, rawBaseCents - discountCents);

	let subtotalCents = baseSubtotalCents;
	let taxCents = 0;
	let totalCents = baseSubtotalCents;

	if (baseSubtotalCents > 0 && taxRateBps > 0) {
		if (taxInclusive) {
			totalCents = baseSubtotalCents;
			taxCents = Math.round((totalCents * taxRateBps) / (10000 + taxRateBps));
			subtotalCents = totalCents - taxCents;
		} else {
			subtotalCents = baseSubtotalCents;
			taxCents = Math.round((subtotalCents * taxRateBps) / 10000);
			totalCents = subtotalCents + taxCents;
		}
	}

	let remainderWaivedCents = 0;
	if (voucher && totalCents > 0 && totalCents < 50) {
		remainderWaivedCents = totalCents;
		subtotalCents = 0;
		taxCents = 0;
		totalCents = 0;
	}

	return {
		rawSubtotalCents: rawBaseCents,
		discountCents,
		remainderWaivedCents,
		freeVoucher: Boolean(voucher && totalCents === 0),
		subtotalCents,
		taxCents,
		totalCents,
		finalAmountInCents: totalCents,
		taxRateBps,
		taxLabel,
		taxInclusive,
		voucherCode: voucher ? voucher.code : null,
	};
}

function calculateSkuAmountCents({
	sku,
	quantity = 1,
	voucher = null,
	addOns = [],
}, config = {}) {
	const catalog = config.skuCatalog || SKU_CATALOG;
	const key = String(sku || '').trim().toLowerCase();
	const entry = catalog[key];
	if (!entry) {
		throw new Error(`Unknown billing SKU: ${sku}`);
	}
	const qty = Math.max(1, Math.floor(Number(quantity) || 1));
	const baseLineCents = qty * entry.unitPriceCents;
	const lineItems = [{
		sku: entry.sku,
		engine: entry.engine,
		label: entry.label,
		quantity: qty,
		unitPriceCents: entry.unitPriceCents,
		lineTotalCents: baseLineCents,
		cogsCents: qty * entry.cogsCents,
	}];

	let rawBaseCents = baseLineCents;
	let estimatedCogsCents = qty * entry.cogsCents;
	for (const addOn of Array.isArray(addOns) ? addOns : []) {
		const addKey = String(addOn?.sku || '').trim().toLowerCase();
		const addEntry = catalog[addKey];
		if (!addEntry) {
			throw new Error(`Unknown billing add-on SKU: ${addOn?.sku}`);
		}
		const addQty = Math.max(1, Math.floor(Number(addOn.quantity) || 1));
		const addTotal = addQty * addEntry.unitPriceCents;
		const addCogs = addQty * addEntry.cogsCents;
		rawBaseCents += addTotal;
		estimatedCogsCents += addCogs;
		lineItems.push({
			sku: addEntry.sku,
			engine: addEntry.engine,
			label: addEntry.label,
			quantity: addQty,
			unitPriceCents: addEntry.unitPriceCents,
			lineTotalCents: addTotal,
			cogsCents: addCogs,
		});
	}

	const totals = applyVoucherAndTax(rawBaseCents, voucher, config);
	return {
		sku: entry.sku,
		engine: entry.engine,
		quantity: qty,
		lineItems,
		estimatedCogsCents,
		...totals,
	};
}

module.exports = {
	parsePromoVouchers,
	formatPaymentReference,
	calculateAmountCents,
	SKU_CATALOG,
	estimateSkuCogsCents,
	applyVoucherAndTax,
	calculateSkuAmountCents,
};

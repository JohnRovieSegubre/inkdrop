'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
	parsePromoVouchers,
	calculateAmountCents,
	SKU_CATALOG,
	estimateSkuCogsCents,
	calculateSkuAmountCents,
} = require('../lib/billing');

const BASE_CFG = {
	pricing: {
		firstPageBw: 109,
		firstPageColor: 129,
		bw: 25,
		color: 50,
		legalMultiplier: 1.25,
		duplexDiscount: 0.95,
	},
	minChargeCents: 109,
	taxRateBps: 500,
	taxLabel: 'GST',
	taxInclusive: false,
};

test('calculateAmountCents handles partial pageRange single-page quote and GST', () => {
	const res = calculateAmountCents({
		numPages: 1,
		copies: 1,
		isColor: false,
		paperSize: 'letter',
		isDuplex: true,
	}, BASE_CFG);
	assert.equal(res.effectiveDuplex, false);
	assert.equal(res.rawSubtotalCents, 109);
	assert.equal(res.subtotalCents, 109);
	assert.equal(res.taxCents, 5);
	assert.equal(res.totalCents, 114);
	assert.equal(res.remainderWaivedCents, 0);
	assert.equal(res.freeVoucher, false);
});

test('calculateAmountCents auto-waives 1-49c remainder when partial voucher drops total below 50c', () => {
	const vouchers = parsePromoVouchers('NEARFREE:80');
	const res = calculateAmountCents({
		numPages: 1,
		copies: 1,
		isColor: false,
		paperSize: 'letter',
		isDuplex: false,
		voucher: vouchers.get('NEARFREE'),
	}, BASE_CFG);
	assert.equal(res.rawSubtotalCents, 109);
	assert.equal(res.discountCents, 80);
	assert.equal(res.remainderWaivedCents, 30);
	assert.equal(res.subtotalCents, 0);
	assert.equal(res.taxCents, 0);
	assert.equal(res.totalCents, 0);
	assert.equal(res.freeVoucher, true);
});

test('calculateSkuAmountCents prices 4x6 thermal label with GST and COGS', () => {
	const res = calculateSkuAmountCents({ sku: 'label_4x6', quantity: 2 }, BASE_CFG);
	assert.equal(res.engine, 'label');
	assert.equal(res.rawSubtotalCents, 398);
	assert.equal(res.taxCents, 20);
	assert.equal(res.totalCents, 418);
	assert.equal(res.estimatedCogsCents, 12);
	assert.equal(res.lineItems.length, 1);
});

test('calculateSkuAmountCents supports passport_id and cardstock/staple add-ons', () => {
	const photo = calculateSkuAmountCents({ sku: 'passport_id', quantity: 1 }, BASE_CFG);
	assert.equal(photo.engine, 'photo');
	assert.equal(photo.rawSubtotalCents, 1499);
	assert.equal(photo.estimatedCogsCents, 29);
	assert.equal(photo.totalCents, 1574);

	const docWithAddOns = calculateSkuAmountCents({
		sku: 'doc_standard',
		quantity: 1,
		addOns: [
			{ sku: 'cardstock', quantity: 2 },
			{ sku: 'staple', quantity: 1 },
		],
	}, BASE_CFG);
	assert.equal(docWithAddOns.rawSubtotalCents, 109 + 150 + 50);
	assert.equal(docWithAddOns.lineItems.length, 3);
	assert.equal(docWithAddOns.estimatedCogsCents, 4 + 36 + 2);
});

test('calculateSkuAmountCents auto-waives 1-49c remainder on partial SKU voucher', () => {
	const res = calculateSkuAmountCents({
		sku: 'photo_4x6',
		quantity: 1,
		voucher: { code: 'TRY110', type: 'fixed', value: 110 },
	}, BASE_CFG);
	assert.equal(res.rawSubtotalCents, 149);
	assert.equal(res.discountCents, 110);
	assert.equal(res.remainderWaivedCents, 41);
	assert.equal(res.totalCents, 0);
	assert.equal(res.freeVoucher, true);
});

test('calculateSkuAmountCents rejects unknown SKUs and add-ons and estimateSkuCogsCents returns 0 for unknown', () => {
	assert.throws(() => calculateSkuAmountCents({ sku: 'poster_a0' }, BASE_CFG), /Unknown billing SKU/);
	assert.throws(
		() => calculateSkuAmountCents({ sku: 'doc_standard', addOns: [{ sku: 'foil_gold', quantity: 1 }] }, BASE_CFG),
		/Unknown billing add-on SKU/
	);
	assert.equal(estimateSkuCogsCents('poster_a0', 3), 0);
	assert.equal(estimateSkuCogsCents('label_4x6', 3), 3 * SKU_CATALOG.label_4x6.cogsCents);
});

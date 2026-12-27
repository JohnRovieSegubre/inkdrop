'use strict';

// Server-rendered receipt HTML template.
// Owned by: inkdrop-uiux-designer

function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function renderReceiptHtml(receipt) {
	const fmtMoney = (cents) => `${String(receipt.currency || 'cad').toUpperCase()} $${(Number(cents || 0) / 100).toFixed(2)}`;
	const taxRatePct = (Number(receipt.taxRateBps || 0) / 100).toFixed(2).replace(/\.00$/, '');
	const modeText = `${receipt.isColor ? 'Color' : 'Black & White'}, ${receipt.paperSize === 'legal' ? 'Legal' : 'Letter'}, ${receipt.isDuplex ? 'Double-sided' : 'Single-sided'}`;
	const bnLine = receipt.businessTaxId ? `<div class="receipt-row"><span>${escapeHtml(receipt.taxLabel)} #</span><span>${escapeHtml(receipt.businessTaxId)}</span></div>` : '';
	const hasDiscount = Number(receipt.discountCents) > 0;
	const hasWaiver = Number(receipt.remainderWaivedCents) > 0;
	const rawSubtotalLine = hasDiscount && Number(receipt.rawSubtotalCents) > 0
		? `<div class="receipt-row"><span>Original Subtotal</span><span>${escapeHtml(fmtMoney(receipt.rawSubtotalCents))}</span></div>`
		: '';
	const promoLabel = `Promo${receipt.voucherCode ? ` (${escapeHtml(receipt.voucherCode)})` : ''}${hasWaiver ? ' + &lt;$0.50 waived' : ''}`;
	const discountLine = hasDiscount
		? `<div class="receipt-row receipt-discount"><span>${promoLabel}</span><span>-${escapeHtml(fmtMoney(receipt.discountCents))}</span></div>`
		: '';
	const supportLine = receipt.supportContact ? `<p class="hint">Support: ${escapeHtml(receipt.supportContact)}</p>` : '';
	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>InkDrop Receipt ${escapeHtml(receipt.ref)}</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body class="theme-light">
  <main class="card card-upload stack-md receipt-card">
    <div class="text-center stack-sm">
      <h1 class="brand-title">InkDrop</h1>
      <p class="brand-subtitle">Itemized Print Receipt</p>
    </div>
    <div class="receipt-rows">
      <div class="receipt-row"><span>Reference</span><strong>${escapeHtml(receipt.ref)}</strong></div>
      <div class="receipt-row"><span>Date (UTC)</span><span>${escapeHtml(String(receipt.ts || '').replace('T', ' ').slice(0, 19))}</span></div>
      <div class="receipt-row"><span>Document</span><span>${Number(receipt.numPages)} page(s) &times; ${Number(receipt.copies)} cop${Number(receipt.copies) === 1 ? 'y' : 'ies'}</span></div>
      <div class="receipt-row"><span>Options</span><span>${escapeHtml(modeText)}</span></div>
      ${rawSubtotalLine}
      ${discountLine}
      <div class="receipt-row"><span>Subtotal</span><span>${escapeHtml(fmtMoney(receipt.subtotalCents))}</span></div>
      <div class="receipt-row"><span>${escapeHtml(receipt.taxLabel)} (${escapeHtml(taxRatePct)}%${receipt.taxInclusive ? ' incl.' : ''})</span><span>${escapeHtml(fmtMoney(receipt.taxCents))}</span></div>
      <div class="receipt-row receipt-total"><strong>Total</strong><strong>${escapeHtml(fmtMoney(receipt.totalCents))}</strong></div>
      ${bnLine}
    </div>
    <p class="trust-note">Privacy notice: This receipt stores no filename, email, IP address, or print code. Your uploaded file was deleted after printing.</p>
    ${supportLine}
    <div class="row-justify-center no-print">
      <button type="button" class="btn btn-primary" onclick="window.print()">Print / Save PDF</button>
      <a href="/" class="btn btn-soft">Back to Upload</a>
    </div>
  </main>
</body>
</html>`;
}

module.exports = {
	escapeHtml,
	renderReceiptHtml,
};

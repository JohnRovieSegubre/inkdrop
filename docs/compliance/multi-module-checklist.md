# InkDrop Multi-Module Compliance Checklist (Canada)

> **Important:** This checklist is an engineering/operations preparation document—not legal or tax advice. Final GST/HST registration, receipt wording, privacy notices, and B2B contracts require review by a licensed **Canadian CPA and lawyer** before live launch.

## 1. CRA GST/HST & SKU Tax Treatment
- Keep `TAX_RATE_BPS=0` in live mode whenever `BUSINESS_TAX_ID` is blank (enforced fail-closed at startup).
- Confirm with a Canadian CPA whether all multi-module SKUs (`doc_standard`, `cardstock`, `staple`, `label_4x6`, `photo_4x6`, `photo_5x7`, `photo_6x8`, `passport_id`, `scan_page`) carry the same GST/HST rate in the operating province/territory (NWT and Alberta: 5% GST).
- Monitor `rolling4QGrossRevenueCents` on `GET /metrics/pilot` against the **CA$30,000** small-supplier threshold. Higher average tickets from photo/ID and shipping-label jobs accelerate crossing this threshold.
- Ensure `MOCK_PAYMENTS` runs and 100%-free vouchers (`totalCents === 0`) remain excluded from CRA rolling 4-quarter taxable revenue.
- Verify receipt line items clearly display pre-discount subtotal, promo code/discount, `<$0.50` waived remainder (when applicable), net subtotal, tax label/rate, total, and CRA BN once registered.

## 2. PIPEDA / Provincial Privacy & Zero-PII Deletion
- **Passport / ID Photos:** Treated as higher-sensitivity personal imagery. Retain **zero** copies after print completion; purge temp buffers and preview directories in `finally` blocks immediately after spooling.
- **Ephemeral Password-Protected PDF Unlocking (Approved Copy Direction):**
  - *Screen copy:* "Your password is used once in memory to unlock this file for printing and is never saved, logged, or sent to any third party."
- **Instant Manual Purge ("Delete My File Now") (Approved Copy Direction):**
  - *Screen copy:* "Deletes your uploaded file and temporary previews from this kiosk immediately. This cannot be undone."
- **Shipping Labels:** 4x6 carrier PDFs may contain customer names/addresses—apply identical zero-PII deletion and never persist label filenames or extracted text in receipts or telemetry.
- Maintain zero-PII deletion audit events (`printed`, `ttl_expired`, `user_deleted`, `preauth_voided`) without logging filenames, emails, IPs, or print codes.

## 3. Copyright Act User-Responsibility Notice
Display a brief, plain-English notice on upload/service selection screens confirming users are responsible for having the right to reproduce copyrighted materials (books, sheet music, licensed artwork, official documents).

## 4. Stripe Terminal / Interac Debit (Phase 2 Gate)
- Card-not-present Visa/Mastercard uses manual pre-auth/capture (`requires_capture`).
- **Interac Debit on Stripe Terminal does not support manual pre-auth/capture**—it requires immediate capture and a dedicated refund path for jams/aborted prints. Do not enable live Interac until the separate payment state machine and refund SOP are audited and tested.

# InkDrop Multi-Module Packaging, Canadian Retail Pricing & Per-SKU KPIs

> **Status:** Wave 1 GTM Proposal (`thread-multi-module-prep`, `docs/gtm-multi-module-packaging`) — ready for `inkdrop-finance-legal` unit-economics & margin RACI review.
> **Currency & Tax Baseline:** All figures are in **CA$**, **pre-tax** (`TAX_INCLUSIVE=false`, `TAX_RATE_BPS=500` / 5% GST for Northwest Territories & Alberta; `BUSINESS_TAX_ID` required when `MOCK_PAYMENTS=false`).
> **Important:** Hardware add-on prices reflect current task benchmarks; consumable COGS, monthly SaaS fees, and volume forecasts are **modeled assumptions** clearly labeled as `(modeled)` and must be reconciled against live vendor invoices and pilot actuals. All new engines remain **feature-flagged OFF by default** (`ENABLE_LABEL_PRINTER=false`, `ENABLE_PHOTO_PRINTER=false`, `ENABLE_FINISHING=false`) so the lean Yellowknife laser pilot ships unchanged.

---

## 1. Three Venue Tiers (Option C — Hybrid Wedge Packaging)

InkDrop expands from a lean Yellowknife pilot to a vending-sized multi-module kiosk using a **strictly modular hardware & software ladder**. Every tier shares the same core server, zero-PII deletion guarantee, and Stripe payment stack.

| Attribute | Tier 1: Lean Laser Pilot | Tier 2: Laser + 4×6 Shipping Labels | Tier 3: Full Vending-Size Kiosk |
| :--- | :--- | :--- | :--- |
| **Core Hardware** | Commercial duplex laser printer (Letter/Legal, B&W + Color) + edge bridge (Pi 5 / Android Termux) | Tier 1 **+ `Zebra ZD421d`** 4×6 direct-thermal label printer (raw ZPL/TCP-9100) | Tier 2 **+ `DNP DS620A`** dye-sub photo printer + finishing-capable laser (cardstock/internal staple); *optional flatbed scanner / ID camera* |
| **Incremental Hardware Add-On (CA$)** | Baseline (existing pilot unit) | **~CA$792 – CA$837** *(Zebra ZD421d)* | **+~CA$1,419** *(DNP DS620A)* **+ ~CA$235** *(initial 4×6 media kit)*; finishing laser/scanner quoted separately |
| **Feature Flags** | All new flags `false` | `ENABLE_LABEL_PRINTER=true` | `ENABLE_LABEL_PRINTER=true`, `ENABLE_PHOTO_PRINTER=true`, `ENABLE_FINISHING=true` |
| **Payment Default** | QR-only online Stripe (`2.9% + CA$0.30`) | QR-only online **or** optional Stripe Terminal (`2.7% + CA$0.05` / Interac `CA$0.15`) | Stripe Terminal recommended (tap/chip + Interac Debit for baskets ≥ CA$3.70) + QR mobile upload |
| **B2B White-Label SaaS *(modeled)*** | **CA$99/mo** per kiosk (pilot promo/waived during 60–90d validation) | **CA$199/mo** per kiosk *(+Stripe Connect Direct Charges)* | **CA$349 – CA$399/mo** per kiosk *(multi-engine SLA, white-label theme, supply alerts)* |
| **Primary Value Wedge** | Zero-staff emergency doc printing in Northern/regional indoor venues | E-commerce returns, Canada Post/courier labels, hotels & apartment mailrooms | One-stop self-serve print center: docs, labels, cardstock/stapled packets, 4×6–6×8 photos, ID/passport prints |

> **Graceful Degradation Rule (GTM Promise):** An empty thermal label roll or DNP photo ribbon **disables only that SKU** (`engines.label` / `engines.photo`); core Letter/Legal document printing continues uninterrupted.

---

## 2. Canadian Retail Pricing Sheet (Pre-Tax CA$)

Baseline document pricing matches `lib/billing.js` and `.env.example` (`MIN_CHARGE_CENTS=109`, `PRICE_FIRST_PAGE_BW=109`, `PRICE_FIRST_PAGE_COLOR=129`, `PRICE_PER_PAGE_BW=25`, `PRICE_PER_PAGE_COLOR=50`, `PRICE_MULTIPLIER_LEGAL=1.25`, `PRICE_DISCOUNT_DUPLEX=0.95`).

### 2.1 Document Engine (`document` — Tier 1+)

| SKU Code | Description | Retail Price (CA$) | Assumed Consumable COGS *(modeled)* | Benchmark Reference |
| :--- | :--- | :--- | :--- | :--- |
| `doc_bw_first` | Letter B&W, 1st page (stepped floor) | **CA$1.09** | CA$0.04 / page (`.env.example`) | PrintWithMe US$1.09 / UPS Store CA$3.50 setup + CA$0.26/p |
| `doc_bw_extra` | Letter B&W, each additional page | **CA$0.25** | CA$0.04 / page | NWT Archives CA$0.25/p; Staples CA$0.10–0.19/p |
| `doc_color_first` | Letter Color, 1st page | **CA$1.29** | CA$0.14 / page (`.env.example`) | PrintWithMe $1.29 1st page |
| `doc_color_extra` | Letter Color, each additional page | **CA$0.50** | CA$0.14 / page | Staples self-serve CA$0.59–0.69/p |
| `doc_legal_mult` | Legal size multiplier (all pages) | **×1.25** | ~1.2× paper | Active `lib/billing.js` rule |
| `doc_duplex_disc` | Duplex discount (`numPages > 1`) | **×0.95** (5% off) | Lower paper cost | Active `lib/billing.js` rule |

### 2.2 Finishing Add-Ons (`document` + `ENABLE_FINISHING` — Tier 3)

| SKU Code | Description | Retail Price (CA$) | Assumed Consumable COGS *(modeled)* | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `finish_cardstock` | Heavy cardstock media (`media-type`) surcharge | **+CA$0.75 / sheet** | CA$0.18 / sheet *(modeled)* | Resumes, flyers, certificates |
| `finish_staple` | Internal corner staple (`finishings`) | **+CA$0.50 / set** | CA$0.02 / staple *(modeled)* | Contracts, multi-page packets; hidden if `!stapleSupported` |

### 2.3 Thermal Shipping Label Engine (`label` — Tier 2+)

| SKU Code | Description | Retail Price (CA$) | Assumed Consumable COGS *(modeled)* | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `label_4x6_first` | Single 4×6 thermal shipping label (auto-cropped from 8.5×11 PDF) | **CA$1.99** | CA$0.06 / label *(modeled)* | Zero toner/ink; covers Stripe online fee while beating CA$3.50+ counter setup fees |
| `label_4x6_extra` | Additional 4×6 label in same paid basket | **CA$0.99 / label** | CA$0.06 / label *(modeled)* | Encourages multi-return batching |

### 2.4 Dye-Sub Photo & ID Engine (`photo` — Tier 3)

> **DNP DS620A Media Assumption *(modeled)*:** `CA$235` media kit for ~800 4×6 equivalents = **~CA$0.29 / 4×6 sheet** (and ~CA$0.59 per 5×7 / 6×8 cut equivalent). Reconcile against actual Canadian distributor invoices (freight to Yellowknife adds ~8–15% landed cost, modeled separately).

| SKU Code | Description | Retail Price (CA$) | Assumed Consumable COGS *(modeled)* | Market Positioning |
| :--- | :--- | :--- | :--- | :--- |
| `photo_4x6_single` | 1× 4×6 glossy/matte photo print | **CA$1.49** | CA$0.29 / print *(modeled)* | Convenience premium vs. Staples same-day **CA$0.36** (wait/pickup); absorbs online Stripe fee |
| `photo_4x6_pack5` | 5× 4×6 photo bundle *(suggested Wave 2 preset)* | **CA$4.99** (CA$1.00 ea) | CA$1.45 / bundle *(modeled)* | Lifts basket above CA$3.70 Interac crossover |
| `photo_5x7` | 1× 5×7 photo print | **CA$2.99** | CA$0.59 / print *(modeled)* | Staples same-day benchmark: **CA$1.29** |
| `photo_6x8` | 1× 6×8 photo print | **CA$4.99** | CA$0.59 / print *(modeled)* | Gift/framing tier |
| `photo_id_sheet` | Self-serve Passport / ID digital crop sheet (unverified) | **CA$14.99** | CA$0.29 / sheet *(modeled)* | High-margin add-on; clear UI disclaimer that kiosk prints user-supplied/cropped images without government compliance guarantee |

> **Voucher Floor Note (`lib/billing.js`):** Existing promo voucher logic auto-waives any `1–49¢` CAD remainder below Stripe's 50¢ minimum (`remainderWaivedCents`). Track waived remainders on Tier 2/3 SKUs separately from paid revenue.

---

## 3. Target Venue Segments (Yellowknife/NWT + Alberta Benchmarks)

| Segment | Recommended Tier | Yellowknife / NWT Fit (Pop. 22,795 in YK, 2026) | Alberta Expansion Benchmark | Key Buying Trigger |
| :--- | :--- | :--- | :--- | :--- |
| **Hotels, Lodges & Extended-Stay** | Tier 1 → Tier 2 | Business & government travelers printing boarding passes, receipts, return labels | Edmonton / Calgary / Red Deer airport & business hotels | Eliminates front-desk staff printing & return-label favors |
| **Apartments, Condos & Mailrooms** | Tier 2 | Downtown YK residential towers | Calgary/Edmonton high-rise & student housing | Residents print leases + Amazon/courier returns 24/7 |
| **Independent Pharmacies, Convenience & Grocers** | Tier 2 → Tier 3 | High-traffic indoor retail with limited full-service print competition | Suburban strip-mall retailers & parcel pick-up counters | High-margin passive foot-traffic monetizer |
| **Campus, Coworking & Municipal Hubs** | Tier 1 (or Tier 3 finishing) | Aurora College / coworking / government service lobbies | NAIT/SAIT/MacEwan off-campus hubs | Cardstock + stapled packets without IT-managed MFPs |
| **Libraries & Archives (Complementary)** | Tier 1 / B2B SaaS | Public/community centres where existing desks charge CA$0.25/p (e.g., NWT Archives) | Calgary (CA$0.15 B&W / CA$0.30 color) & Edmonton (CA$0.10 B&W) | White-label cashless QR/Stripe upgrade for legacy coin-op kiosks |

> **Northern Logistics Note:** Hardware and DNP/Zebra media freight to Yellowknife carries a winter/remote surcharge *(modeled +8–15% landed COGS)*. Always validate single-unit **Tier 1** demand (60–90 day cap) before deploying Tier 2/3 capital.

---

## 4. Stripe Canada Fee Sensitivity (Online QR vs. Terminal vs. Interac)

Published standard Canadian Stripe rates (2026, pre-tax; note GST/HST applies to Stripe fees — +5% in NWT/AB):
- **Online Domestic Card (QR mobile default):** `2.9% + CA$0.30`
- **Stripe Terminal Card-Present:** `2.7% + CA$0.05` *(international cards +0.8%; Tap to Pay adds CA$0.15)*
- **Stripe Terminal Interac Debit:** **Flat `CA$0.15`** *(no pre-auth holds, no offline support, in-person refund only, no online payment links)*
- **Interac vs. Terminal Card Crossover:** `0.027X + 0.05 = 0.15` → **X = CA$3.70** (below CA$3.70, Terminal credit card is cheaper than Interac; at/above CA$3.70, Interac wins).

| Sample Basket (Pre-Tax CA$) | SKU Example | Online Fee (`2.9%+0.30`) | Fee % | Terminal Card (`2.7%+0.05`) | Interac Debit (`0.15`) | Cheapest Rail | Gross Margin After Online Fee + COGS *(modeled)* |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **CA$1.09** | `doc_bw_first` (1p) | CA$0.33 | 30.4% | **CA$0.08** | CA$0.15 | Terminal Card | **CA$0.72** (66.0%) |
| **CA$1.29** | `doc_color_first` (1p) | CA$0.34 | 26.2% | **CA$0.08** | CA$0.15 | Terminal Card | **CA$0.81** (62.8%) |
| **CA$1.49** | `photo_4x6_single` | CA$0.34 | 23.0% | **CA$0.09** | CA$0.15 | Terminal Card | **CA$0.86** (57.7%) |
| **CA$1.99** | `label_4x6_first` | CA$0.36 | 18.0% | **CA$0.10** | CA$0.15 | Terminal Card | **CA$1.57** (78.9%) |
| **CA$2.99** | `photo_5x7` | CA$0.39 | 12.9% | **CA$0.13** | CA$0.15 | Terminal Card | **CA$2.01** (67.2%) |
| **CA$4.99** | `photo_4x6_pack5` / `photo_6x8` | CA$0.44 | 8.9% | CA$0.18 | **CA$0.15** | **Interac Debit** | **CA$3.10–CA$3.96** (62–79%)* |
| **CA$14.99** | `photo_id_sheet` | CA$0.73 | 4.9% | CA$0.45 | **CA$0.15** | **Interac Debit** | **CA$13.97** (93.2%) |

*\*`photo_4x6_pack5` COGS CA$1.45 → CA$3.10 (62.1%); `photo_6x8` COGS CA$0.59 → CA$3.96 (79.4%).*

**Strategic Takeaway for GTM & Pricing:**
1. **Tier 1 (QR-only)** keeps hardware CapEx minimal; stepped CA$1.09 / CA$1.29 floors absorb the fixed CA$0.30 online fee.
2. **Tier 2/3** should bundle multi-print incentives (e.g., `photo_4x6_pack5`, extra labels) to push average order value (AOV) **≥ CA$3.70**, unlocking **Stripe Terminal + Interac** savings (cutting payment fees from ~18–30% down to **~1–8%**) once transaction volume justifies reader hardware.
3. **Never promise offline Interac** in venue sales decks — credit/QR fallbacks remain mandatory on flaky Northern LTE links.

---

## 5. Required Per-SKU KPIs for `/metrics/pilot` (Wave 2 Handoff for `inkdrop-builder`)

To evaluate hardware payback (Zebra ~CA$792–837; DNP ~CA$1,419 + CA$235 media) and optimize venue tier upgrades, Wave 2 should extend zero-PII pilot metrics (`GET /metrics/pilot`, strictly excluding `mock: true` and separating live `pi_voucher_*` prints from test mode) with the following **per-engine & per-SKU** schema:

### 5.1 Engine & SKU Breakdown Fields (`byEngine` / `bySku`)

| Metric Key | Type | Definition | GTM / Finance Decision Use |
| :--- | :--- | :--- | :--- |
| `engine` | `'document' \| 'label' \| 'photo'` | Target physical engine from Wave 1 router | Track active module share & uptime |
| `sku` | `string` | e.g., `doc_bw`, `doc_color`, `label_4x6`, `photo_4x6`, `photo_5x7`, `photo_6x8`, `photo_id_sheet` | Rank revenue & demand per SKU |
| `uploadedJobs` | `number` | Zero-PII upload attempts tagged by engine/service | Funnel top for conversion rate |
| `paidJobs` | `number` | Successfully paid non-mock jobs (excluding `freeVoucher` unless separately flagged) | Real unit demand |
| `freeVoucherJobs` | `number` | Live `pi_voucher_*` jobs where `totalCents === 0` (`mock: false`) | Prevent promo prints from skewing paid AOV |
| `completedJobs` | `number` | Jobs confirmed dispatched/printed | Reliability & refund risk |
| `failedOrRefundedJobs` | `number` | Print failures, jams, or voided pre-auths | Trigger service SLA alerts |
| `uploadToPaidConversionRate` | `number` (0–1) | `paidJobs / max(uploadedJobs, 1)` | Identify price or UX drop-off per SKU |
| `grossRevenueCents` | `number` | Pre-tax subtotal after discounts (`subtotalCents`) | Top-line venue rev-share basis |
| `discountCents` | `number` | Total voucher discount cents | Promo CAC tracking |
| `remainderWaivedCents` | `number` | Total `1–49¢` Stripe-floor waivers | Leakage control |
| `estimatedStripeFeesCents` | `number` | Modeled fee by `paymentRail` (`online_card`, `terminal_card`, `interac`, `voucher`) | Rail-switch ROI tracking |
| `estimatedCogsCents` | `number` | Consumable COGS (`COGS_PER_PAGE_*`, plus Wave 2 env vars `COGS_LABEL_4X6_CENTS`, `COGS_PHOTO_4X6_CENTS`, `COGS_PHOTO_5X7_CENTS`, `COGS_PHOTO_6X8_CENTS`, `COGS_CARDSTOCK_CENTS`, `COGS_STAPLE_CENTS`) | True net margin per SKU |
| `finishingAddOnCounts` | `{ cardstockSheets, stapleSets }` | Counts of Wave 1 finishing flags used | Justify finishing-capable laser upgrades |
| `lowDpiWarningCount` | `number` | Count of photo/passport jobs triggering low-DPI crop warnings | Correlate with refunds/complaints |
| `engineDegradedMinutes` | `number` | Cumulative time `engines.<name>` reported empty/offline while `document` stayed healthy | Validate graceful-degradation SLA |

### 5.2 Payback Targets (Modeled Benchmarks for Sales Reviews)

- **Tier 2 Zebra ZD421d Add-On (~CA$815 midpoint):** At ~CA$1.57 contribution margin per single `label_4x6_first` online job → **~519 single labels** (~6 labels/day for 90 days) to break even on hardware *(excludes SaaS & venue rev-share)*.
- **Tier 3 DNP DS620A Add-On (~CA$1,419 + CA$235 media = CA$1,654):** Blended mix of 4×6/5×7/ID sheets (modeled avg contribution **~CA$3.00–CA$4.50 / job**) → **~368–551 photo/ID jobs** (~4–6 jobs/day for 90 days) to break even on hardware *(faster if ID/passport sheets represent ≥10% of photo mix)*.

---

## 6. Next Steps & Ownership Gate

1. **`inkdrop-finance-legal` (RACI Reviewer):** Verify unit-economics math, CRA GST/HST fee treatment, Yellowknife freight assumptions, and B2B SaaS / rev-share floors.
2. **`inkdrop-builder` (Wave 2):** Wire per-SKU pricing constants, `COGS_*` env vars, and `byEngine` / `bySku` rollups into `GET /metrics/pilot` (and align with `lib/billing.js`).
3. **No External Outreach:** Do not send pricing sheets or pilot pitches externally until John signs off post-review.

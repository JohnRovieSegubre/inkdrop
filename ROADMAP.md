# InkDrop Roadmap & Single Source of Truth

> **Last updated:** 2026-12-30 (`main @ 2c3c4bb`)
> **Purpose:** One consolidated map of InkDrop's current baseline, hardware upgrade tiers, planned Phase 2 features, physical kiosk packaging notes, and deliberate scope exclusions. Designed to link cleanly to existing repo specs (and index neatly with tools like Graphify).

---

## 1. Current Baseline (Shipped on `main`)

- **Core Kiosk & Edge Engine:** Node.js server (`server.js`), SQLite WAL persistence (`db.js`), IPP-first printer adapter with PJL/9100 fallback (`printer.js`), HMAC-SHA256 signed outbound heartbeats (`telemetry.js`), zero-CDN web UI (`public/index.html`, `public/kiosk.html`, `public/admin.html`), and zero-PII deletion audit logging.
- **Payments & Billing (`lib/billing.js`):** Stripe `capture_method: 'manual'` pre-auth with IPP completion gating, auto-void on failure, stepped CAD pricing (`CA$1.09` B&W / `CA$1.29` color first page, `5%` GST for NWT/AB), single-use promo vouchers (1–49¢ CAD remainder auto-waiver), and multi-SKU catalog synced with [`docs/gtm/multi-module-packaging.md`](docs/gtm/multi-module-packaging.md) (PR #21, PR #28).
- **Print Controls & Security (PR #25, PR #27):** Encrypted PDF unlock (`qpdf --password-file=-`), replace/instant zero-PII purge, `scaleMode` / `orientation` / guarded `duplexEdge` forwarded to IPP, and capability clamping in `pollPrinterStatus()`.
- **Multi-Format Conversion (PR #29):** 14 new printable formats (`.txt`, `.csv`, `.tsv`, `.md`, `.tif`/`.tiff`, Office/ODF/RTF via sandboxed headless LibreOffice) in `lib/converters.js` and `lib/edgeStorage.js`.
- **Multi-Engine Router (PR #22 — Merged, Flagged OFF):** 3-engine registry (`document`, `label`, `photo`), raw ZPL/TCP-9100 adapter, 4×6 label/photo/passport croppers (`preview.js`), and graceful per-engine degradation (`telemetry.js`).

---

## 2. Strategic Rollout (Option C — Hybrid Wedge)

### Phase 1 — Yellowknife Flagship Pilot (60–90 Days)
- **Scope:** 1–2 indoor, climate-controlled local venues (e.g., coworking, hotel lobby, office plaza) at 0–10% amenity rev-share.
- **Hardware:** Tier 1 duplex laser only, headless Linux edge box (Pi 5 or Intel N100/N150 mini-PC replacing the dev Termux phone), QR-only online Stripe checkout (CA\$0 terminal CapEx).
- **Pre-pilot gates:**
  - Real-hardware IPP fault-injection soak test (jam, empty tray, Wi-Fi drop, pre-auth auto-void recovery).
  - Copyright Act user-responsibility notice, 24-month PIPEDA/PIPA/Law 25 breach-log template, `deletion_audit.jsonl` rotation, and laminated 1-page staff jam/toner SOP.
- **Graduation targets:** `≥99%` uptime, `<1–2%` failed-print/refund rate, `≥CA$1.50` average ticket, and `>250` paid jobs/mo before expanding to Tier 2/3 hardware or a fleet.

### Phase 2 — Alberta & National B2B White-Label SaaS
- **Business model:** BYO-printer white-label SaaS (`CA$99–$399/mo` per kiosk, modeled) using **Stripe Connect Direct Charges** (venue acts as Merchant of Record), starting in Alberta (shared 5% GST-only tax regime).
- **Platform & compliance upgrades:**
  - Outbound-only multi-printer edge connector (Princh PCC-style, zero inbound venue ports) and per-tenant config (`tenant_id` / `kiosk_id`, `?tenant=` demo switcher, CSS theme tokens).
  - Per-engine / per-SKU rollups on `GET /metrics/pilot` (`byEngine`, `bySku`, `lowDpiWarningCount`, `engineDegradedMinutes`) — see Section 5 of [`docs/gtm/multi-module-packaging.md`](docs/gtm/multi-module-packaging.md).
  - Provincial GST/HST/QST presets, EN/FR localization (Quebec Bill 96), EC-M V6+ QR encoder (replacing V4 78-byte cap), and WCAG AA contrast fixes (`CSA/ASC B651.2:25`, `≤48"` reach height).
  - Optional **Stripe Terminal (S700 / S710 4G LTE)** with a separate **immediate-capture + in-person refund** state machine for **Interac Debit** (`CA$0.15` flat, cheaper than card-present at baskets `≥CA$3.70`).
  - Optional LTE failover (`Teltonika RUT241`) and USB/GPIO cabinet temp/humidity monitoring.
  - Migrate `receipts.jsonl` / `pilot_metrics.jsonl` into indexed SQLite tables with CSV export.

---

## 3. Hardware Upgrade Ladder (Feature Flags & Physical Status)

All expansion engines remain **OFF by default** so the lean Tier 1 pilot ships unchanged.

| Tier | Feature Flag | Hardware Module | Repo Status | Modeled Add-On (CAD) |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | *(core)* | Commercial duplex laser (Letter/Legal, B&W + Color, e.g., Brother HL-L5200DW / HP M555dn) + optional 550-sheet 2nd tray | Active (`PR #22`, `#27`, `#29`) | Baseline |
| **Tier 2** | `ENABLE_LABEL_PRINTER` | `Zebra ZD421d` 4×6 direct-thermal label printer (raw ZPL / TCP-9100) | Coded (`printer.js`, `preview.js`), flag OFF | `~CA$792–$837` |
| **Tier 3** | `ENABLE_PHOTO_PRINTER` | `DNP DS620A` dye-sub photo printer (`4×6`, `5×7`, `6×8`, passport/ID sheets) | Croppers & SKUs merged (`PR #22`, `#28`), USB/IPP driver pending | `~CA$1,419` + `~CA$235` media kit |
| **Tier 3** | `ENABLE_FINISHING` | Finishing-capable commercial laser (cardstock `media-type`, corner staple `finishings=4`) | IPP flags coded (`printer.js`), flag OFF | Quoted per model |
| **Tier 3 (Opt.)** | *(none yet)* | Compact ADF scanner (`Epson DS-770 II`) / flush ID reader (`ARH Combo Scan`) | `scan_page` SKU stub only (`lib/billing.js`), no driver | Quoted per model |

---

## 4. Standing Kiosk Tower Packaging Notes (Tier 3 Max-Upgrade Fit)

If building or commissioning a freestanding floor tower to hold the full Tier 3 stack:
- **Recommended outer footprint:** `24" W × 26–28" D × 64–68" H` (`22" W` exterior gets too tight for color/finishing lasers on pull-out rails).
- **Vertical stack (`~63.1" H` usable):**
  1. `0–12"` — Plinth, Linux edge box, LTE router (external SMA antennas), surge strip, spare paper.
  2. `12–33"` — Color duplex laser (`~15" H`) + optional 550-sheet tray (`+5.1" H`) on telescopic slide-out shelf, front output chute.
  3. `33–42"` — Reinforced slide-out shelf holding `Zebra ZD421d` (`6.98" W`) + `DNP DS620A` (`10.8" W`) side-by-side (`17.8" W` combined). *Keep this bay blanked off for Tier 1 pilots.*
  4. `42–64"` — Touchscreen + angled Stripe S700/S710 sidecar (`≤48"` reach height for `CSA/ASC B651.2:25`), optional flush 2D QR scanner, optional front-slot ADF / flush glass ID reader (skip hinged flatbed MFPs inside closed towers).
- **Electrical & thermal rules:**
  - **Serialize heater loads** in `printer.js`: laser fuser peak (`~1,368–1,677 W`) + DNP DS620A (`~468 W`) + compute exceeds a standard Canadian `15 A / 120 V` breaker (`1,800 W` max). Never put a laser printer on a cheap battery UPS.
  - Use a horizontal **thermal baffle** above the printer bay with filtered bottom intake louvers and top-rear exhaust fans (`10–32°C`, `20–80% RH`).

---

## 5. Explicitly Out of Scope ("Do Not Build Yet")

- **Consumer accounts, prepaid print credits, or stored-value wallets** — breaks the no-app/no-account wedge and adds FINTRAC/RPAA deferred-revenue overhead.
- **Physical thermal receipt printers & cash/coin acceptors** — InkDrop uses zero-PII digital QR receipts and cashless Stripe rails.
- **Walk-up USB flash-drive printing** — excluded for malware/BadUSB risk (if ever added, require USBGuard mass-storage allowlisting, BIOS USB-boot lock, and `ro,nosuid,nodev,noexec` mounts).
- **Custom single-piece sheet-metal tower, LTE router, or K8s fleet dashboard before pilot graduation** — validate demand on Tier 1 first.

---

## 6. Related Repository Docs

- [`ARCHITECTURE_V2.md`](ARCHITECTURE_V2.md) — Core edge architecture & hardware choices.
- [`docs/gtm/multi-module-packaging.md`](docs/gtm/multi-module-packaging.md) — Tiers 1–3, CAD pricing, Stripe Canada fee matrix, and Wave 2 `/metrics/pilot` KPIs.
- [`docs/compliance/multi-module-checklist.md`](docs/compliance/multi-module-checklist.md) — Multi-module and Stripe Terminal compliance checklist.

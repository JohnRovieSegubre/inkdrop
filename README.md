# InkDrop

Self-service printing kiosk built around the **Option C — Hybrid Wedge** strategy: launch 1–2 low-cost QR-first indoor laser duplex pilots (60–90 day timebox), then package proven metrics into a B2B white-label SaaS offering.

## Features
- **Stepped pricing & CRA GST/HST** (`server.js`, `.env.example`): Configurable 1st-page floor (`PRICE_FIRST_PAGE_BW=109`, `PRICE_FIRST_PAGE_COLOR=129`, `MIN_CHARGE_CENTS=109`) plus incremental per-page rates, legal multiplier, duplex discount, and tax (`TAX_RATE_BPS=500`, `TAX_LABEL=GST`, `TAX_INCLUSIVE=false`).
- **Stripe manual capture & webhook safety**: Uses `capture_method: 'manual'` with deterministic idempotency keys, captures only after print submission succeeds, releases holds on print failure, verifies `metadata.printCode` on `/print`, and exposes signature-verified `POST /webhooks/stripe`.
- **IPP-first printer adapter** (`printer.js`): Supports `Get-Printer-Attributes` (`0x000b`) with capability detection (`duplexSupported`, `legalSupported`, `colorSupported`), `Validate-Job` (`0x0004`), `Get-Job-Attributes` (`0x0009`), and `Print-Job` (`0x0002`), with PJL/9100 and `simulate` fallbacks.
- **Zero-CDN offline frontend** (`public/`): Upload portal (`/`), touchscreen kiosk (`/kiosk.html`) with offline SVG QR rendering, semantic CSS tokens (`styles.css`), and upfront auto-delete trust copy.
- **Zero-PII deletion audit & pilot metrics**: Appends non-PII deletion records (`printed`, `ttl_expired`, `paid_retention_expired`, `orphan_sweep`) to `deletion_audit.jsonl` and serves aggregated pilot stats at `GET /metrics/pilot`.
- **Hardening & CI**: Env-gated `TRUST_PROXY`, security headers, sliding-window rate limits on `/get-job-details`, `/upload`, and `/create-payment-intent`, `%PDF-` magic-byte verification, no internal storage filename leaks, and GitHub Actions CI (`.github/workflows/ci.yml`).

## Structure
- `server.js` — Express server, pricing/tax math, Stripe manual capture, webhooks, zero-PII audit/metrics.
- `printer.js` — IPP (`0x0002`/`0x0004`/`0x0009`/`0x000b`), PJL/9100, and simulate adapters.
- `public/index.html` — Customer upload UI (`/`).
- `public/kiosk.html` — Kiosk touchscreen UI (`/kiosk.html`).
- `public/styles.css` — Zero-CDN stylesheet with semantic tokens.
- `test/server.test.js` — Automated `node:test` suite covering pricing, HTTP security, webhooks, rate limits, IPP/PJL, orphan sweep, and pilot metrics.
- `ARCHITECTURE_V2.md` — Option C pilot architecture specification.
- `.env.example` — Template for Stripe keys, pricing, tax, webhook secret, proxy/rate limits, and printer config.

## Quick Start (Local / Termux on Android)
```bash
# On Android Termux, install Node.js, Git, and libvips (for sharp)
pkg update && pkg install -y nodejs-lts git libvips

git clone https://github.com/JohnRovieSegubre/inkdrop.git
cd inkdrop
npm install
cp .env.example .env
# Fill in your Stripe TEST keys in .env (or set MOCK_PAYMENTS=true for local demo)
npm start
```

Open two browser tabs on your local network:
- **Customer UI:** `http://localhost:3000/` (or `http://<LAN-IP>:3000/`)
- **Kiosk UI:** `http://localhost:3000/kiosk.html` (or `http://<LAN-IP>:3000/kiosk.html`)

## Testing
```bash
npm test
```

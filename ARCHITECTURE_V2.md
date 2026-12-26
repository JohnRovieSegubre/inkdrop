# INKDROP ARCHITECTURE SPECIFICATION (v2.1 — Option C Hybrid Wedge)
Goal: Run a reliable, low-cost, QR-first indoor laser duplex pilot (60–90 day timebox) and convert validated operational metrics into a repeatable B2B white-label SaaS offering.

## 1. PILOT & HARDWARE STACK

### A. Controller / Kiosk Runtime
*   **Device**: Mini-PC or tablet running Node.js 22+ (`npm start`) in a locked indoor placement.
*   **Payment Mode**: QR-first Stripe PaymentIntents (online manual-capture authorization, captured only after print submission succeeds). Tap-to-Pay / Terminal hardware is deferred until pilot volume justifies it.
*   **Connectivity**: Standard venue LAN or LTE failover router keeping the printer on a private subnet (`192.168.x.x`).

### B. Printer Engine
*   **Class**: Workgroup laser duplex printer (e.g., Brother HL-L5200DW / HL-L6200DW or equivalent IPP-capable device).
*   **Protocol**: **IPP** (`PRINTER_MODE=ipp`, primary) supporting `Get-Printer-Attributes` (`0x000b`), `Validate-Job` (`0x0004`), `Print-Job` (`0x0002`), and `Get-Job-Attributes` (`0x0009`). **PJL/9100** (`PRINTER_MODE=pjl`) remains available as fallback.
*   **Security**: Printer stays isolated on the local subnet; only the InkDrop host communicates with it.

## 2. SOFTWARE & DATA LIFECYCLE

### A. Pricing & Tax
*   Stepped 1st-page pricing covers payment processor minimums (`PRICE_FIRST_PAGE_BW=109`, `PRICE_FIRST_PAGE_COLOR=129`, `MIN_CHARGE_CENTS=109` CAD default).
*   CRA GST/HST is configured via `TAX_RATE_BPS`, `TAX_LABEL`, `TAX_INCLUSIVE`, and optional `BUSINESS_TAX_ID`.

### B. Payment Safety
*   Live `paymentIntents.create()` uses `capture_method: 'manual'` with deterministic idempotency keys.
*   `POST /print` verifies `paymentIntent.metadata.printCode` matches the requested code, validates job options via IPP `Validate-Job` (`0x0004`), submits via `Print-Job`, and captures the hold only on success (releasing the hold on failure).
*   `POST /webhooks/stripe` verifies signatures with `express.raw()` mounted before JSON parsing.

### C. Privacy & Auto-Delete Lifecycle
*   PDF uploads require `%PDF-` magic-byte headers; images are normalized to orientation-aware PDFs via `sharp` + `pdf-lib`.
*   Files are unlinked immediately after print completion or TTL expiry, with an orphan sweep removing stale unreferenced files.
*   Deletion audits (`deletion_audit.jsonl`) and pilot metrics (`GET /metrics/pilot`) store **zero PII** (no filenames, original names, IPs, or print codes).

## 3. CUSTOMER FLOW
1.  **Scan / Visit**: User scans the offline SVG QR code or opens `/` on their phone.
2.  **Upload**: User uploads a PDF or image and receives a 6-digit print code with clear expiry countdown and auto-delete notice.
3.  **Customize**: User enters the code at `/kiosk.html` and selects copies, color, paper size, and duplex.
4.  **Authorize**: Server computes stepped subtotal + tax and creates a manual-capture Stripe PaymentIntent.
5.  **Validate & Print**: Server verifies `metadata.printCode`, runs IPP `Validate-Job`, submits via `Print-Job`, captures payment on success (or releases hold on failure), deletes the file, and records a zero-PII metric + deletion audit entry.

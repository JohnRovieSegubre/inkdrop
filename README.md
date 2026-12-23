# InkDrop

Self-service printing kiosk (**Architecture V2**) extracted cleanly from the January 20, 2026 InkDrop snapshot.

## Structure
- `server.js` — Express server supporting PDF and image-to-PDF (`sharp`) uploads, 6-digit print codes, dynamic pricing, Stripe PaymentIntents (CAD, $0.50 minimum), simulated RAW TCP (`9100`) IP printing, and auto-deletion after print.
- `public/index.html` — Customer upload UI (`/`).
- `public/kiosk.html` — Kiosk touchscreen UI (`/kiosk.html`) with print customization and Stripe Elements.
- `ARCHITECTURE_V2.md` — Hardware & software MVP specification.
- `.env.example` — Template for Stripe keys, pricing, and `PRINTER_IP`.

## Quick Start (Local / Termux on Android)
```bash
# On Android Termux, install Node.js, Git, and libvips (for sharp)
pkg update && pkg install -y nodejs-lts git libvips

git clone https://github.com/JohnRovieSegubre/inkdrop.git
cd inkdrop
npm install
cp .env.example .env
# Fill in your Stripe TEST keys in .env
npm start
```

Open two browser tabs on your local network:
- **Customer UI:** `http://localhost:3000/` (or `http://<LAN-IP>:3000/`)
- **Kiosk UI:** `http://localhost:3000/kiosk.html` (or `http://<LAN-IP>:3000/kiosk.html`)

## Known Minor Quirks (Preserved from Original Snapshot)
- `public/index.html` reads `result.price` instead of `result.priceQuote` (displays `$NaN` after upload).
- `public/index.html` file input uses `accept=".pdf"` even though `server.js` also accepts images via `sharp`.
- `public/kiosk.html` previews a 1-page B&W job at `$0.25`, while `server.js` enforces Stripe's `$0.50 CAD` minimum at payment time.

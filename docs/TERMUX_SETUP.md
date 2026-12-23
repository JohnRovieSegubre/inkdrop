# Running InkDrop on Android with Termux

This guide sets up **InkDrop** directly on an Android phone or tablet so you can test both the Customer UI and Kiosk UI across two browser tabs or two devices on your local Wi-Fi network.

## 1. Install Termux (Important: Avoid Google Play)
Install Termux from either:
- **F-Droid:** https://f-droid.org/en/packages/com.termux/
- **GitHub Releases:** https://github.com/termux/termux-app/releases (pick the `universal` APK)

*(The Google Play Store version is outdated and breaks `pkg install`.)*

## 2. Clone & Run the Setup Script
Open Termux and paste:
```bash
pkg update -y && pkg install -y git
git clone https://github.com/JohnRovieSegubre/inkdrop.git
cd inkdrop
bash scripts/termux-setup.sh
```

The script installs `nodejs-lts`, `git`, and `libvips` (required for `sharp` image-to-PDF conversion), runs `npm install`, and creates `.env` from `.env.example`.

## 3. Add Your Stripe Test Keys
Open `.env` in Termux (`nano .env`) and paste your **Test Mode** keys from the Stripe Dashboard (`Developers → API keys`, with Test Mode enabled):
```env
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
PRINTER_IP=192.168.1.50
```
Save and exit (`Ctrl+O`, `Enter`, `Ctrl+X`).

## 4. Start InkDrop & Test Both UIs
```bash
npm start
```
The server prints both `http://localhost:3000` and your phone's local Wi-Fi IP (for example, `http://192.168.1.42:3000`).

Open **2 browser tabs** (or 2 devices on the same Wi-Fi):
1. **Tab 1 — Customer Upload UI:** `http://localhost:3000/` (or `http://<phone-LAN-IP>:3000/`)
2. **Tab 2 — Kiosk UI:** `http://localhost:3000/kiosk.html` (or `http://<phone-LAN-IP>:3000/kiosk.html`)

### Test Flow
1. Upload a PDF in **Tab 1** to generate a 6-digit print code.
2. Enter that 6-digit code in **Tab 2**, choose copies / color / paper size / duplex, and tap **Proceed to Payment**.
3. Pay with Stripe's test card (`4242 4242 4242 4242`, any future expiry, any 3-digit CVC).
4. Watch Termux log `[Architecture V2] Connecting to Printer at 192.168.1.50:9100...` and confirm the PDF is deleted afterward.

## 5. Keeping the Server Awake (Kiosk Tablet)
If you leave InkDrop running on a dedicated Android kiosk tablet, run `termux-wake-lock` before `npm start` so Android doesn't suspend Node.js in the background.

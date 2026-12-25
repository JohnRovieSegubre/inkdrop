#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

echo "==> Updating Termux packages..."
pkg update -y
pkg install -y nodejs-lts git libvips iproute2

echo "==> Installing InkDrop Node dependencies..."
npm install
echo "==> Ensuring sharp WebAssembly runtime for Android ARM64..."
npm install --cpu=wasm32 sharp@latest

if [ ! -f .env ]; then
  cp .env.example .env
  echo "==> Created .env from .env.example."
  echo "    Edit .env and add your Stripe TEST keys (STRIPE_SECRET_KEY & STRIPE_PUBLISHABLE_KEY) before running 'npm start'."
else
  echo "==> Existing .env detected; leaving it untouched."
fi

echo "==> Setup complete! Run 'npm start' to launch InkDrop on port 3000."

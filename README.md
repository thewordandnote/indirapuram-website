# Indirapuram NYE 2027 (`www.indirapuram.online`)

Complete, production-ready event landing page, guest registration system, and server-verified Razorpay payment integration for **Indirapuram NYE 2027** (31 December 2026, Indirapuram, Ghaziabad).

---

## Project Structure

```text
indirapuram-nye/
├── public/
│   └── index.html        # Dark-luxury responsive landing page & Razorpay Checkout client
├── server.js             # Express API, server-side pricing, HMAC-SHA256 verification, SQLite & CSV export
├── package.json          # Node.js dependencies and start scripts
├── .env.example          # Environment configuration template
├── .gitignore            # Excludes .env, node_modules, and SQLite database files
└── README.md             # Setup, testing, deployment, and credential checklist
```

---

## Quick Start (Local / GitHub Codespaces)

1. **Install dependencies:**
   ```bash
   cd indirapuram-nye
   npm install
   ```

2. **Create `.env` from `.env.example`:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and set:
   - `RAZORPAY_KEY_ID` (e.g. `rzp_test_...`)
   - `RAZORPAY_KEY_SECRET` (your Razorpay test/live secret)
   - `ADMIN_EXPORT_TOKEN` (a strong random string for downloading paid registrations)

3. **Start the server:**
   ```bash
   npm start
   ```
   Open `http://localhost:3000` in your browser.

---

## Payment Security Architecture

- **Server-Side Pricing:** The browser only sends `passType` (`"couple"` or `"stag"`). The server enforces ₹2,500 (`250000` paise) for Couple Pass and ₹2,000 (`200000` paise) for Stag Pass.
- **Secret Key Protection:** `RAZORPAY_KEY_SECRET` never leaves `server.js`.
- **Two-Layer Verification (`/api/verify-payment`):**
  1. Verifies the Razorpay HMAC-SHA256 signature (`order_id + "|" + razorpay_payment_id`) using constant-time comparison (`crypto.timingSafeEqual`) against the `order_id` stored on the server.
  2. Fetches the payment directly from Razorpay's API (`razorpay.payments.fetch`) to verify currency (`INR`), exact amount, order mapping, and payment status (`captured` or `authorized`) before generating a unique Registration ID (`IND27-XXXXXX`).
- **Idempotency:** Duplicate verification calls for an already-paid order return the existing Registration ID without creating duplicate records or duplicate emails.

---

## Organiser Private CSV Export

Attendee data is never exposed publicly. To download a CSV of all verified paid registrations (including mobile numbers and emails for the **28–29 December 2026** entry-pass dispatch):

```bash
curl -H "Authorization: Bearer YOUR_ADMIN_EXPORT_TOKEN" \
  https://www.indirapuram.online/api/admin/export.csv \
  -o paid-registrations.csv
```

---

## What Requires Your Credentials Before Going Live

1. **Razorpay Keys (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`):** Required to create orders and verify payments. Start with Razorpay Test Mode (`rzp_test_...`) and switch to Live Mode (`rzp_live_...`) after KYC activation.
2. **SMTP Credentials (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`):** Optional. Without SMTP credentials, registrations are still verified and stored in SQLite, and the UI clearly informs the guest without pretending an email was sent. Once configured, confirmation emails dispatch automatically upon payment verification.
3. **SMS / WhatsApp Pass Dispatch (28–29 December 2026):** Guest mobile numbers and emails are persisted in SQLite and exported via CSV so you can send the final entry pass and exact venue location on 28–29 December 2026.

---

## Deployment & Persistent Storage Requirement

This project uses **SQLite (`better-sqlite3`)** stored at `DB_PATH` (default `./data/registrations.db`).

- **VPS / Dedicated Server (Ubuntu + Nginx + PM2):** Local disk is persistent by default. Put Nginx in front with Let's Encrypt HTTPS (`certbot`) and proxy port `80/443` to `127.0.0.1:3000`.
- **Container / PaaS Platforms (Render, Railway, Fly.io):** Containers reset their ephemeral filesystem on redeploy. You **must** mount a persistent disk/volume (e.g. `/data`) and set `DB_PATH=/data/registrations.db` in your environment variables so registrations are never lost on redeploy.
- **Venue & Timing Updates:** Edit `VENUE_DISPLAY_TEXT` and `EVENT_TIMING_TEXT` in `.env` and restart the server—no code changes required.

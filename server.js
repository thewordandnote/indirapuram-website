'use strict';

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Database = require('better-sqlite3');
const Razorpay = require('razorpay');
const nodemailer = require('nodemailer');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;

// Trust proxy when deployed behind Nginx, Cloudflare, Render, Railway, etc.
app.set('trust proxy', 1);

// ---------------------------------------------------------------------------
// 1. Canonical Event & Ticket Pricing Configuration (Server-Side Truth)
// ---------------------------------------------------------------------------
const TICKET_CATALOG = Object.freeze({
  couple: {
    id: 'couple',
    name: 'Couple Pass',
    amountINR: 2500,
    amountPaise: 250000,
    guestsCount: 2,
    description: 'Entry for 2 guests (Couple) — Includes soft drinks, refreshments, snacks & dinner'
  },
  stag: {
    id: 'stag',
    name: 'Stag Pass',
    amountINR: 2000,
    amountPaise: 200000,
    guestsCount: 1,
    description: 'Entry for 1 guest (Stag) — Includes soft drinks, refreshments, snacks & dinner'
  }
});

const EVENT_CONFIG = {
  eventName: process.env.EVENT_NAME || 'Indirapuram NYE 2027',
  eventDate: process.env.EVENT_DATE || '31 December 2026',
  eventLocation: process.env.EVENT_LOCATION || 'Indirapuram, Ghaziabad, Uttar Pradesh, India',
  venueDisplayText:
    process.env.VENUE_DISPLAY_TEXT ||
    'Curated Venue in Indirapuram, Ghaziabad (Exact address & schedule shared on 28–29 Dec 2026)',
  eventTimingText:
    process.env.EVENT_TIMING_TEXT ||
    'Evening Onwards (Final gate & dinner schedule shared on 28–29 Dec 2026)',
  passDeliveryWindow: process.env.PASS_DELIVERY_WINDOW || '28–29 December 2026',
  inclusions: ['Soft Drinks', 'Refreshments', 'Snacks', 'Dinner']
};

// ---------------------------------------------------------------------------
// 2. Database Initialization (SQLite with WAL mode for concurrency & durability)
// ---------------------------------------------------------------------------
const dbPath = path.resolve(process.env.DB_PATH || path.join(__dirname, 'data', 'registrations.db'));
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS registrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    registration_id TEXT UNIQUE,
    razorpay_order_id TEXT NOT NULL UNIQUE,
    razorpay_payment_id TEXT UNIQUE,
    razorpay_signature TEXT,
    pass_type TEXT NOT NULL CHECK(pass_type IN ('couple', 'stag')),
    pass_name TEXT NOT NULL,
    amount_inr INTEGER NOT NULL,
    amount_paise INTEGER NOT NULL,
    primary_guest_name TEXT NOT NULL,
    partner_guest_name TEXT,
    mobile TEXT NOT NULL,
    email TEXT NOT NULL,
    age_confirmed INTEGER NOT NULL CHECK(age_confirmed = 1),
    terms_accepted INTEGER NOT NULL CHECK(terms_accepted = 1),
    payment_status TEXT NOT NULL DEFAULT 'created' CHECK(payment_status IN ('created', 'paid', 'failed')),
    failure_reason TEXT,
    email_sent INTEGER NOT NULL DEFAULT 0,
    email_status_note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    paid_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_registrations_status ON registrations(payment_status);
  CREATE INDEX IF NOT EXISTS idx_registrations_order_id ON registrations(razorpay_order_id);
  CREATE INDEX IF NOT EXISTS idx_registrations_reg_id ON registrations(registration_id);
`);

// Prepared statements
const stmtInsertOrder = db.prepare(`
  INSERT INTO registrations (
    razorpay_order_id, pass_type, pass_name, amount_inr, amount_paise,
    primary_guest_name, partner_guest_name, mobile, email,
    age_confirmed, terms_accepted, payment_status
  ) VALUES (
    @razorpay_order_id, @pass_type, @pass_name, @amount_inr, @amount_paise,
    @primary_guest_name, @partner_guest_name, @mobile, @email,
    1, 1, 'created'
  )
`);

const stmtGetByOrderId = db.prepare(`SELECT * FROM registrations WHERE razorpay_order_id = ?`);
const stmtGetByPaymentId = db.prepare(`SELECT * FROM registrations WHERE razorpay_payment_id = ?`);

const stmtMarkPaid = db.prepare(`
  UPDATE registrations
  SET
    registration_id = @registration_id,
    razorpay_payment_id = @razorpay_payment_id,
    razorpay_signature = @razorpay_signature,
    payment_status = 'paid',
    paid_at = datetime('now')
  WHERE razorpay_order_id = @razorpay_order_id AND payment_status != 'paid'
`);

const stmtUpdateEmailStatus = db.prepare(`
  UPDATE registrations
  SET email_sent = @email_sent, email_status_note = @email_status_note
  WHERE registration_id = @registration_id
`);

const stmtMarkFailed = db.prepare(`
  UPDATE registrations
  SET payment_status = 'failed', failure_reason = @failure_reason
  WHERE razorpay_order_id = @razorpay_order_id AND payment_status = 'created'
`);

const stmtGetPaidRegistrations = db.prepare(`
  SELECT
    registration_id,
    pass_name,
    amount_inr,
    primary_guest_name,
    partner_guest_name,
    mobile,
    email,
    razorpay_order_id,
    razorpay_payment_id,
    email_sent,
    paid_at
  FROM registrations
  WHERE payment_status = 'paid'
  ORDER BY paid_at ASC
`);

// ---------------------------------------------------------------------------
// 3. Razorpay & Optional SMTP Clients
// ---------------------------------------------------------------------------
function getRazorpayClient() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret || keyId.includes('your_key_id_here') || keySecret.includes('your_razorpay_key_secret_here')) {
    return null;
  }
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

function isSmtpConfigured() {
  return Boolean(
    (process.env.SMTP_HOST || '').trim() &&
    (process.env.SMTP_USER || '').trim() &&
    (process.env.SMTP_PASS || '').trim()
  );
}

async function sendConfirmationEmail(registration) {
  if (!isSmtpConfigured()) {
    return {
      sent: false,
      note: 'SMTP not configured on server. Registration saved securely for 28–29 Dec 2026 entry-pass dispatch.'
    };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST.trim(),
      port: parseInt(process.env.SMTP_PORT, 10) || 587,
      secure: String(process.env.SMTP_SECURE).toLowerCase() === 'true',
      auth: {
        user: process.env.SMTP_USER.trim(),
        pass: process.env.SMTP_PASS.trim()
      }
    });

    const partnerLine = registration.partner_guest_name
      ? `Partner Guest: ${registration.partner_guest_name}\n`
      : '';

    const textBody = [
      `Registration Confirmed — ${EVENT_CONFIG.eventName}`,
      ``,
      `Dear ${registration.primary_guest_name},`,
      `Your registration and online payment for ${EVENT_CONFIG.eventName} on ${EVENT_CONFIG.eventDate} have been confirmed.`,
      ``,
      `Registration ID: ${registration.registration_id}`,
      `Pass Category: ${registration.pass_name}`,
      `Amount Paid: INR ${registration.amount_inr}`,
      `Primary Guest: ${registration.primary_guest_name}`,
      partnerLine ? partnerLine.trim() : null,
      `Registered Mobile: ${registration.mobile}`,
      `Razorpay Payment ID: ${registration.razorpay_payment_id}`,
      ``,
      `Inclusions: Soft drinks, refreshments, snacks, and dinner.`,
      `Entry Pass & Venue Dispatch: Your official digital entry pass along with exact venue location and timing instructions will be sent to this email address and your registered mobile number on ${EVENT_CONFIG.passDeliveryWindow}.`,
      ``,
      `Important: Entry is strictly restricted to guests aged 18 years and older. Valid government photo ID is mandatory at the venue gate.`,
      ``,
      `— Indirapuram.online`
    ]
      .filter((line) => line !== null)
      .join('\n');

    await transporter.sendMail({
      from: process.env.SMTP_FROM || `"Indirapuram NYE 2027" <${process.env.SMTP_USER.trim()}>`,
      to: registration.email,
      subject: `Confirmed: ${EVENT_CONFIG.eventName} (${registration.registration_id})`,
      text: textBody
    });

    return { sent: true, note: 'Confirmation email sent successfully.' };
  } catch (err) {
    console.error('[SMTP Error]', err.message);
    return {
      sent: false,
      note: 'Payment verified and saved, but confirmation email failed to dispatch via SMTP.'
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Security Middleware & Rate Limiting
// ---------------------------------------------------------------------------
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
        frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
        connectSrc: ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
        imgSrc: ["'self'", 'data:', 'https://*.razorpay.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com']
      }
    }
  })
);

app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many registration attempts. Please try again after 15 minutes.' }
});

const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many verification requests. Please wait a few minutes.' }
});

const exportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many export requests.' }
});

// ---------------------------------------------------------------------------
// 5. Validation Helpers
// ---------------------------------------------------------------------------
function sanitizeName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
}

function normalizeIndianMobile(value) {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[\s\-()+]/g, '');
  // Accept 10-digit Indian mobile starting with 6-9, with optional 91 or 0 prefix
  const match = digits.match(/^(?:91|0)?([6-9]\d{9})$/);
  return match ? match[1] : null;
}

function isValidEmail(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length > 160) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

function generateUniqueRegistrationId() {
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `IND27-${randomPart}`;
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------------------------------------------------------------------------
// 6. API Routes
// ---------------------------------------------------------------------------

// Public event metadata & configuration status
app.get('/api/config', (req, res) => {
  const razorpayConfigured = Boolean(getRazorpayClient());
  res.json({
    success: true,
    event: EVENT_CONFIG,
    tickets: {
      couple: {
        id: TICKET_CATALOG.couple.id,
        name: TICKET_CATALOG.couple.name,
        amountINR: TICKET_CATALOG.couple.amountINR,
        guestsCount: TICKET_CATALOG.couple.guestsCount
      },
      stag: {
        id: TICKET_CATALOG.stag.id,
        name: TICKET_CATALOG.stag.name,
        amountINR: TICKET_CATALOG.stag.amountINR,
        guestsCount: TICKET_CATALOG.stag.guestsCount
      }
    },
    integrations: {
      razorpayConfigured,
      smtpConfigured: isSmtpConfigured(),
      smsConfigured: Boolean((process.env.SMS_PROVIDER || '').trim() && (process.env.SMS_API_KEY || '').trim())
    }
  });
});

// Step 1: Validate registration details & create Razorpay Order on server
app.post('/api/create-order', orderLimiter, async (req, res) => {
  try {
    const razorpay = getRazorpayClient();
    if (!razorpay) {
      return res.status(503).json({
        success: false,
        message: 'Online payment gateway is not configured yet. Please add valid RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env.'
      });
    }

    const {
      passType,
      primaryGuestName,
      partnerGuestName,
      mobile,
      email,
      ageConfirmed,
      termsAccepted
    } = req.body || {};

    // Validate pass type strictly against server-side catalog
    const ticket = TICKET_CATALOG[passType];
    if (!ticket) {
      return res.status(400).json({
        success: false,
        message: 'Invalid ticket category selected. Choose Couple Pass or Stag Pass.'
      });
    }

    const cleanPrimaryName = sanitizeName(primaryGuestName);
    if (cleanPrimaryName.length < 2 || cleanPrimaryName.length > 80) {
      return res.status(400).json({
        success: false,
        message: 'Please enter the primary guest full name (2–80 characters).'
      });
    }

    let cleanPartnerName = null;
    if (ticket.id === 'couple') {
      cleanPartnerName = sanitizeName(partnerGuestName);
      if (cleanPartnerName.length < 2 || cleanPartnerName.length > 80) {
        return res.status(400).json({
          success: false,
          message: 'Partner full name is required for a Couple Pass.'
        });
      }
    }

    const normalizedMobile = normalizeIndianMobile(mobile);
    if (!normalizedMobile) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid 10-digit Indian mobile number.'
      });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid email address.'
      });
    }
    const cleanEmail = email.trim().toLowerCase();

    if (ageConfirmed !== true) {
      return res.status(400).json({
        success: false,
        message: 'You must confirm that all registered guests are 18 years or older.'
      });
    }

    if (termsAccepted !== true) {
      return res.status(400).json({
        success: false,
        message: 'You must accept the event terms and conditions to proceed.'
      });
    }

    const receipt = `nye27_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;

    const order = await razorpay.orders.create({
      amount: ticket.amountPaise,
      currency: 'INR',
      receipt,
      notes: {
        event: EVENT_CONFIG.eventName,
        pass_type: ticket.id,
        primary_guest: cleanPrimaryName,
        mobile: normalizedMobile
      }
    });

    stmtInsertOrder.run({
      razorpay_order_id: order.id,
      pass_type: ticket.id,
      pass_name: ticket.name,
      amount_inr: ticket.amountINR,
      amount_paise: ticket.amountPaise,
      primary_guest_name: cleanPrimaryName,
      partner_guest_name: cleanPartnerName,
      mobile: normalizedMobile,
      email: cleanEmail
    });

    return res.json({
      success: true,
      keyId: process.env.RAZORPAY_KEY_ID.trim(),
      orderId: order.id,
      amount: ticket.amountPaise,
      currency: 'INR',
      passName: ticket.name,
      amountINR: ticket.amountINR,
      prefill: {
        name: cleanPrimaryName,
        email: cleanEmail,
        contact: `+91${normalizedMobile}`
      }
    });
  } catch (err) {
    console.error('[Create Order Error]', err);
    return res.status(500).json({
      success: false,
      message: 'Unable to initiate payment order. Please check Razorpay credentials or try again.'
    });
  }
});

// Step 2: Verify HMAC-SHA256 signature & fetch payment from Razorpay API before confirming
app.post('/api/verify-payment', verifyLimiter, async (req, res) => {
  try {
    const razorpay = getRazorpayClient();
    if (!razorpay) {
      return res.status(503).json({
        success: false,
        message: 'Payment gateway is not configured on the server.'
      });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

    if (
      typeof razorpay_order_id !== 'string' ||
      typeof razorpay_payment_id !== 'string' ||
      typeof razorpay_signature !== 'string' ||
      !razorpay_order_id.trim() ||
      !razorpay_payment_id.trim() ||
      !razorpay_signature.trim()
    ) {
      return res.status(400).json({
        success: false,
        message: 'Missing required payment verification parameters.'
      });
    }

    const orderId = razorpay_order_id.trim();
    const paymentId = razorpay_payment_id.trim();
    const signature = razorpay_signature.trim();

    // Look up the order created by our server (never trust client-only state)
    const existingReg = stmtGetByOrderId.get(orderId);
    if (!existingReg) {
      return res.status(404).json({
        success: false,
        message: 'Order record not found on server.'
      });
    }

    // Idempotency check: prevent duplicate payment verification & duplicate registration IDs
    if (existingReg.payment_status === 'paid') {
      return res.json({
        success: true,
        duplicate: true,
        message: 'Payment already verified.',
        registration: {
          registrationId: existingReg.registration_id,
          passName: existingReg.pass_name,
          amountINR: existingReg.amount_inr,
          primaryGuestName: existingReg.primary_guest_name,
          partnerGuestName: existingReg.partner_guest_name,
          mobile: existingReg.mobile,
          email: existingReg.email,
          paymentId: existingReg.razorpay_payment_id,
          passDeliveryWindow: EVENT_CONFIG.passDeliveryWindow,
          emailSent: Boolean(existingReg.email_sent),
          emailStatusNote: existingReg.email_status_note
        }
      });
    }

    // Prevent reusing the same payment ID across different orders
    const existingByPayment = stmtGetByPaymentId.get(paymentId);
    if (existingByPayment && existingByPayment.razorpay_order_id !== orderId) {
      return res.status(409).json({
        success: false,
        message: 'This payment ID is already associated with another registration.'
      });
    }

    // 1. Cryptographic HMAC-SHA256 verification using server-stored order_id
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET.trim())
      .update(`${existingReg.razorpay_order_id}|${paymentId}`)
      .digest('hex');

    if (!timingSafeEqualHex(expectedSignature, signature)) {
      stmtMarkFailed.run({
        razorpay_order_id: orderId,
        failure_reason: 'HMAC-SHA256 signature verification mismatch'
      });
      return res.status(400).json({
        success: false,
        message: 'Payment signature verification failed. Registration cannot be confirmed.'
      });
    }

    // 2. Fetch actual payment details from Razorpay API to verify status, amount & order match
    const paymentDetails = await razorpay.payments.fetch(paymentId);
    if (
      !paymentDetails ||
      paymentDetails.order_id !== existingReg.razorpay_order_id ||
      paymentDetails.amount !== existingReg.amount_paise ||
      paymentDetails.currency !== 'INR' ||
      !['captured', 'authorized'].includes(paymentDetails.status)
    ) {
      stmtMarkFailed.run({
        razorpay_order_id: orderId,
        failure_reason: `Gateway verification mismatch (status=${paymentDetails?.status}, amount=${paymentDetails?.amount})`
      });
      return res.status(400).json({
        success: false,
        message: 'Payment could not be verified with Razorpay records.'
      });
    }

    // Generate unique Registration ID (retry on rare collision)
    let registrationId = generateUniqueRegistrationId();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const result = stmtMarkPaid.run({
          registration_id: registrationId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
          razorpay_order_id: orderId
        });
        if (result.changes === 0) {
          // Concurrent request already marked it paid
          const refreshed = stmtGetByOrderId.get(orderId);
          return res.json({
            success: true,
            duplicate: true,
            registration: {
              registrationId: refreshed.registration_id,
              passName: refreshed.pass_name,
              amountINR: refreshed.amount_inr,
              primaryGuestName: refreshed.primary_guest_name,
              partnerGuestName: refreshed.partner_guest_name,
              mobile: refreshed.mobile,
              email: refreshed.email,
              paymentId: refreshed.razorpay_payment_id,
              passDeliveryWindow: EVENT_CONFIG.passDeliveryWindow,
              emailSent: Boolean(refreshed.email_sent),
              emailStatusNote: refreshed.email_status_note
            }
          });
        }
        break;
      } catch (dbErr) {
        if (String(dbErr.message).includes('UNIQUE constraint failed: registrations.registration_id')) {
          registrationId = generateUniqueRegistrationId();
        } else {
          throw dbErr;
        }
      }
    }

    const confirmedReg = stmtGetByOrderId.get(orderId);
    const emailResult = await sendConfirmationEmail(confirmedReg);
    stmtUpdateEmailStatus.run({
      registration_id: confirmedReg.registration_id,
      email_sent: emailResult.sent ? 1 : 0,
      email_status_note: emailResult.note
    });

    return res.json({
      success: true,
      registration: {
        registrationId: confirmedReg.registration_id,
        passName: confirmedReg.pass_name,
        amountINR: confirmedReg.amount_inr,
        primaryGuestName: confirmedReg.primary_guest_name,
        partnerGuestName: confirmedReg.partner_guest_name,
        mobile: confirmedReg.mobile,
        email: confirmedReg.email,
        paymentId: confirmedReg.razorpay_payment_id,
        passDeliveryWindow: EVENT_CONFIG.passDeliveryWindow,
        emailSent: emailResult.sent,
        emailStatusNote: emailResult.note
      }
    });
  } catch (err) {
    console.error('[Verify Payment Error]', err);
    return res.status(500).json({
      success: false,
      message: 'Server error while verifying payment. If amount was debited, your order ID is recorded for reconciliation.'
    });
  }
});

// Record explicit payment failure from Razorpay checkout modal
app.post('/api/payment-failed', verifyLimiter, (req, res) => {
  const { razorpay_order_id, reason } = req.body || {};
  if (typeof razorpay_order_id === 'string' && razorpay_order_id.trim()) {
    const cleanReason = typeof reason === 'string' ? reason.slice(0, 200) : 'Payment failed in checkout';
    stmtMarkFailed.run({
      razorpay_order_id: razorpay_order_id.trim(),
      failure_reason: cleanReason
    });
  }
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// 7. Organiser Private CSV Export (Token-Protected, No Public Attendee Exposure)
// ---------------------------------------------------------------------------
function escapeCsvCell(val) {
  if (val === null || val === undefined) return '""';
  const str = String(val).replace(/"/g, '""');
  return `"${str}"`;
}

app.get('/api/admin/export.csv', exportLimiter, (req, res) => {
  const configuredToken = (process.env.ADMIN_EXPORT_TOKEN || '').trim();
  if (!configuredToken || configuredToken.includes('change_this_to_a_strong_random')) {
    return res.status(503).json({
      success: false,
      message: 'ADMIN_EXPORT_TOKEN is not configured securely on the server.'
    });
  }

  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const providedToken = bearerToken || queryToken;

  if (!providedToken || !timingSafeEqualHex(providedToken, configuredToken)) {
    return res.status(401).json({
      success: false,
      message: 'Unauthorized. Provide valid organiser export token.'
    });
  }

  const rows = stmtGetPaidRegistrations.all();
  const headers = [
    'Registration ID',
    'Pass Category',
    'Amount Paid (INR)',
    'Primary Guest Name',
    'Partner Guest Name',
    'Mobile Number',
    'Email Address',
    'Razorpay Order ID',
    'Razorpay Payment ID',
    'Confirmation Email Sent',
    'Paid At (UTC)'
  ];

  const csvLines = [headers.map(escapeCsvCell).join(',')];
  for (const r of rows) {
    csvLines.push(
      [
        r.registration_id,
        r.pass_name,
        r.amount_inr,
        r.primary_guest_name,
        r.partner_guest_name || '',
        r.mobile,
        r.email,
        r.razorpay_order_id,
        r.razorpay_payment_id,
        r.email_sent ? 'Yes' : 'No',
        r.paid_at
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  const filename = `indirapuram-nye-2027-paid-registrations-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(csvLines.join('\n'));
});

// Health endpoint for deployment monitoring
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    event: EVENT_CONFIG.eventName,
    timestamp: new Date().toISOString()
  });
});

// Fallback to index.html for clean URLs
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`========================================================`);
  console.log(` ${EVENT_CONFIG.eventName} Server running on port ${PORT}`);
  console.log(` Database: ${dbPath}`);
  console.log(` Razorpay Configured: ${Boolean(getRazorpayClient()) ? 'YES' : 'NO (Set keys in .env)'}`);
  console.log(` SMTP Email Configured: ${isSmtpConfigured() ? 'YES' : 'NO (Optional)'}`);
  console.log(`========================================================`);
});

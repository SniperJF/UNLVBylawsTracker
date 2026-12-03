const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { sendVerificationEmail, sendPasswordResetEmail } = require('../email');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../middleware/audit');

const router = express.Router();

// Brute-force protection. Keyed on IP + email so one person's typos don't lock
// out everyone else sharing a campus NAT address. Raised from 5 to 10 after a
// rollout where new users burned their attempts before their account existed;
// bcrypt at cost 12 means 10 guesses per quarter hour is still no real risk.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.LOGIN_MAX_ATTEMPTS ?? 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts — try again in 15 minutes' },
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const email = String(req.body?.email || '').toLowerCase();
    const key = `${req.ip}:${email}`;
    rememberKey(email, key, req.ip);
    return key;
  },
});

// Backstop against spraying many different accounts from one address.
const ipLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts from this network — try again later' },
  skipSuccessfulRequests: true,
});

// The limiter is keyed on IP + email, but an admin unlocking someone has no
// idea which address they were on. Remember the keys each email produced so a
// lockout can be cleared by email alone. Bounded, and only ever holds the
// current window's worth of failures.
const seenKeys = new Map(); // email -> { keys:Set, ips:Set }
function rememberKey(email, key, ip) {
  if (!email) return;
  if (seenKeys.size > 500) seenKeys.clear();
  let e = seenKeys.get(email);
  if (!e) { e = { keys: new Set(), ips: new Set() }; seenKeys.set(email, e); }
  if (e.keys.size < 25) { e.keys.add(key); e.ips.add(ip); }
}

/** Clear any active login lockout for an address. Returns what was reset. */
function clearLoginAttempts(email) {
  const e = String(email || '').toLowerCase();
  const rec = seenKeys.get(e);
  if (!rec) return { keys: 0, ips: 0 };
  let keys = 0, ips = 0;
  for (const k of rec.keys) { try { authLimiter.resetKey(k); keys++; } catch {} }
  // Also lift the per-IP spray backstop, or a cleared account can still be
  // refused from the same machine.
  for (const ip of rec.ips) { try { ipLimiter.resetKey(ip); ips++; } catch {} }
  seenKeys.delete(e);
  return { keys, ips };
}

const VALID_ROLES = ['admin','bylaws_chair','faculty_senate_chair','senate_manager','provost_office','unit_submitter','read_only'];

// POST /api/auth/register
router.post('/register', ipLimiter, authLimiter, async (req, res) => {
  const { email, name, password, role_requested, reason } = req.body;
  if (!email || !name || !password) return res.status(400).json({ error: 'Missing required fields' });
  if (typeof email !== 'string' || email.length > 254) return res.status(400).json({ error: 'Invalid email' });
  if (typeof name !== 'string' || name.length > 200) return res.status(400).json({ error: 'Name too long' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be 8–128 characters' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) return res.status(409).json({ error: 'Email already registered' });

  const hash = await bcrypt.hash(password, 12);
  const token = uuidv4();

  try {
    db.prepare(`
      INSERT INTO users (email, name, password_hash, role, approved, email_verified, verify_token)
      VALUES (?, ?, ?, 'read_only', 0, 0, ?)
    `).run(email.toLowerCase(), name.trim(), hash, token);

    db.prepare(`
      INSERT INTO account_requests (email, name, role_requested, reason)
      VALUES (?, ?, ?, ?)
    `).run(email.toLowerCase(), name.trim(), VALID_ROLES.includes(role_requested) ? role_requested : 'read_only', (reason || '').slice(0, 1000));

    await sendVerificationEmail(email.toLowerCase(), name.trim(), token);
    res.json({ message: 'Registration submitted. Check your email to verify, then await admin approval.' });
  } catch {
    res.status(500).json({ error: 'Registration failed' });
  }
});

// GET /api/auth/verify?token=...
router.get('/verify', (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'Missing token' });

  const user = db.prepare('SELECT id FROM users WHERE verify_token = ?').get(token);
  if (!user) return res.status(400).json({ error: 'Invalid or expired token' });

  db.prepare('UPDATE users SET email_verified = 1, verify_token = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
  res.json({ message: 'Email verified. Your account is pending admin approval.' });
});

// POST /api/auth/login
router.post('/login', ipLimiter, authLimiter, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Missing credentials' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get((email + '').toLowerCase());
  // Constant-time: still compare even when user not found to prevent timing attacks
  const dummyHash = '$2b$12$invalidhashpaddingtomatchbcryptlength000000000000000000000';
  const hash = user?.password_hash || dummyHash;
  const valid = await bcrypt.compare(password + '', hash);

  if (!user || !valid) return res.status(401).json({ error: 'Invalid credentials' });
  if (!user.email_verified) return res.status(401).json({ error: 'Email not verified' });
  if (!user.approved) return res.status(401).json({ error: 'Account pending admin approval' });

  const token = jwt.sign(
    { id: user.id, role: user.role, pw_version: user.pw_version },
    process.env.JWT_SECRET,
    { expiresIn: '8h' }
  );
  logAudit(user.id, user.name, 'auth.login', 'user', user.id, null, req.ip);
  res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role } });
});

// POST /api/auth/forgot-password
router.post('/forgot-password', ipLimiter, authLimiter, async (req, res) => {
  const { email } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(((email || '') + '').toLowerCase());
  // Always return success to prevent enumeration
  if (user) {
    const token = uuidv4();
    const expires = Date.now() + 3600 * 1000;
    db.prepare('UPDATE users SET reset_token = ?, reset_expires = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(token, expires, user.id);
    await sendPasswordResetEmail(user.email, user.name, token).catch(() => {});
  }
  res.json({ message: 'If that email is registered, a reset link was sent.' });
});

// POST /api/auth/reset-password
router.post('/reset-password', ipLimiter, authLimiter, async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Missing fields' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be 8–128 characters' });
  }

  const user = db.prepare('SELECT * FROM users WHERE reset_token = ?').get(token);
  if (!user || !user.reset_expires || Date.now() > user.reset_expires) {
    return res.status(400).json({ error: 'Invalid or expired reset token' });
  }

  const hash = await bcrypt.hash(password, 12);
  db.prepare('UPDATE users SET password_hash = ?, pw_version = pw_version + 1, reset_token = NULL, reset_expires = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(hash, user.id);
  res.json({ message: 'Password updated.' });
});

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json(req.user);
});

// POST /api/auth/change-password (own password)
router.post('/change-password', requireAuth, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) return res.status(400).json({ error: 'Missing fields' });
  if (typeof new_password !== 'string' || new_password.length < 8 || new_password.length > 128) {
    return res.status(400).json({ error: 'Password must be 8–128 characters' });
  }

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const valid = await bcrypt.compare(current_password + '', user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Current password incorrect' });

  const hash = await bcrypt.hash(new_password, 12);
  db.prepare('UPDATE users SET password_hash = ?, pw_version = pw_version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(hash, user.id);
  res.json({ message: 'Password updated. Please log in again.' });
});

// POST /api/auth/sse-token — exchange long-lived JWT for a 60-second SSE token
// This keeps JWT off the URL (and out of nginx logs) for EventSource connections
router.post('/sse-token', requireAuth, (req, res) => {
  const token = uuidv4();
  const expiresAt = Date.now() + 60000;
  db.prepare('INSERT INTO sse_tokens (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, req.user.id, expiresAt);
  res.json({ token, expires_in: 60 });
});

// POST /api/auth/logout — purge this user's SSE tokens immediately
router.post('/logout', requireAuth, (req, res) => {
  db.prepare('DELETE FROM sse_tokens WHERE user_id = ?').run(req.user.id);
  logAudit(req.user.id, req.user.name, 'auth.logout', 'user', req.user.id, null, req.ip);
  res.json({ message: 'Logged out' });
});

module.exports = router;
module.exports.clearLoginAttempts = clearLoginAttempts;

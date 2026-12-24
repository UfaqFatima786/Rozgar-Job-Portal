const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const {
  auth,
  getEffectiveUser,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} = require('../middleware/auth');
const {
  ok,
  fail,
  sanitizeText,
  normalizeEmail,
  isValidEmail,
  isStrongPassword,
  hashToken,
  randomToken,
  auditLog,
  notify,
  parseJson,
} = require('../utils/helpers');

function issueSession(user) {
  const effective = getEffectiveUser(user.id);
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  const expiresAt = Date.now() + 14 * 864e5;
  db.prepare(`
    INSERT INTO refresh_tokens(user_id, token_hash, expires_at, created_at)
    VALUES(?, ?, ?, ?)
  `).run(user.id, hashToken(refreshToken), expiresAt, Date.now());
  return { accessToken, refreshToken, token: accessToken, user: effective };
}

// POST /auth/register — Public registration creates Candidate account ONLY (PDF Section 2 rule)
router.post('/register', (req, res) => {
  const name = sanitizeText(req.body.name, 100);
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  const phone = sanitizeText(req.body.phone || '', 30);

  if (!name) return fail(res, 400, 'Full name is required.');
  if (!isValidEmail(email)) return fail(res, 400, 'Enter a valid email address.');
  if (!isStrongPassword(password)) {
    return fail(res, 400, 'Password must be at least 8 characters and include letters and numbers.');
  }
  if (req.body.role && req.body.role !== 'candidate' && req.body.role !== 'seeker') {
    return fail(res, 403, 'Public registration creates Candidate accounts only. Company roles require onboarding or invitation.');
  }
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) {
    return fail(res, 409, 'This email already has an account. Please log in.');
  }

  const verifyRaw = randomToken(20);
  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO users(
      name, email, password, role, phone, account_status, email_verified,
      verification_token_hash, verification_expires_at, created_at
    ) VALUES(?, ?, ?, 'candidate', ?, 'active', 0, ?, ?, ?)
  `).run(name, email, bcrypt.hashSync(password, 10), phone, hashToken(verifyRaw), now + 24 * 36e5, now);

  const userId = Number(info.lastInsertRowid);
  db.prepare(`
    INSERT OR IGNORE INTO candidate_profiles(user_id, updated_at)
    VALUES(?, ?)
  `).run(userId, now);

  notify({
    recipientId: userId,
    type: 'welcome',
    title: 'Welcome to Rozgaar!',
    message: 'Complete your candidate profile and upload your resume to start applying.',
    resourceType: 'profile',
    resourceId: userId,
  });

  auditLog({
    actorId: userId,
    actorEmail: email,
    action: 'user_registered',
    entityType: 'user',
    entityId: userId,
  });

  const session = issueSession({ id: userId });
  const responseData = {
    ...session,
    verificationRequired: true,
    // Provided in non-production/no-SMTP environments so verification can be tested end-to-end
    ...(process.env.SMTP_HOST ? {} : { verificationTokenPreview: verifyRaw }),
  };
  return ok(res, responseData, 'Account created. Please verify your email.', 201);
});

// POST /auth/login
router.post('/login', (req, res) => {
  const email = normalizeEmail(req.body.email);
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!user || !bcrypt.compareSync(password, user.password)) {
    return fail(res, 401, 'Invalid email or password.');
  }
  if (user.account_status === 'suspended') {
    return fail(res, 403, 'Your account is suspended. Contact platform support.');
  }

  auditLog({
    actorId: user.id,
    actorEmail: user.email,
    action: 'user_login',
    entityType: 'user',
    entityId: user.id,
  });

  const session = issueSession(user);
  return ok(res, session, 'Logged in successfully.');
});

// POST /auth/refresh
router.post('/refresh', (req, res) => {
  const refreshToken = String(req.body.refreshToken || '');
  if (!refreshToken) return fail(res, 400, 'Refresh token is required.');
  try {
    const payload = verifyRefreshToken(refreshToken);
    const stored = db.prepare('SELECT * FROM refresh_tokens WHERE token_hash=?').get(hashToken(refreshToken));
    if (!stored || stored.revoked_at > 0 || stored.expires_at < Date.now()) {
      return fail(res, 401, 'Refresh token is invalid or expired.');
    }
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(payload.id);
    if (!user || user.account_status === 'suspended') {
      return fail(res, 401, 'Account unavailable.');
    }
    // Rotate refresh token
    db.prepare('UPDATE refresh_tokens SET revoked_at=? WHERE id=?').run(Date.now(), stored.id);
    const session = issueSession(user);
    return ok(res, session, 'Token refreshed.');
  } catch {
    return fail(res, 401, 'Invalid refresh token.');
  }
});

// POST /auth/logout
router.post('/logout', auth(), (req, res) => {
  const refreshToken = String(req.body.refreshToken || '');
  if (refreshToken) {
    db.prepare('UPDATE refresh_tokens SET revoked_at=? WHERE token_hash=? AND user_id=?')
      .run(Date.now(), hashToken(refreshToken), req.user.id);
  } else {
    db.prepare('UPDATE refresh_tokens SET revoked_at=? WHERE user_id=? AND revoked_at=0')
      .run(Date.now(), req.user.id);
  }
  return ok(res, { loggedOut: true }, 'Logged out.');
});

// GET /auth/me
router.get('/me', auth(), (req, res) => {
  const userRow = db.prepare('SELECT privacy_settings, notification_prefs, avatar_file_id, created_at FROM users WHERE id=?').get(req.user.id);
  const memberships = db.prepare(`
    SELECT cm.id, cm.company_id, cm.role, cm.membership_status, cm.joined_at,
           c.name AS company_name, c.slug, c.verification_status, c.logo_url
    FROM company_members cm
    JOIN companies c ON c.id = cm.company_id
    WHERE cm.user_id=? AND cm.membership_status='active'
  `).all(req.user.id);

  const pendingCompanies = db.prepare(`
    SELECT id, name, verification_status, verification_reason, created_at
    FROM companies WHERE owner_id=?
  `).all(req.user.id);

  return ok(res, {
    user: {
      ...req.user,
      privacySettings: parseJson(userRow?.privacy_settings, {}),
      notificationPrefs: parseJson(userRow?.notification_prefs, {}),
      createdAt: userRow?.created_at || 0,
    },
    memberships,
    ownedCompanies: pendingCompanies,
  });
});

// POST /auth/verify-email
router.post('/verify-email', (req, res) => {
  const token = String(req.body.token || '').trim();
  if (!token) return fail(res, 400, 'Verification token is required.');
  const user = db.prepare('SELECT * FROM users WHERE verification_token_hash=?').get(hashToken(token));
  if (!user || user.verification_expires_at < Date.now()) {
    return fail(res, 400, 'Verification token is invalid or expired.');
  }
  db.prepare(`
    UPDATE users SET email_verified=1, verification_token_hash='', verification_expires_at=0 WHERE id=?
  `).run(user.id);
  auditLog({ actorId: user.id, actorEmail: user.email, action: 'email_verified', entityType: 'user', entityId: user.id });
  return ok(res, { emailVerified: true, user: getEffectiveUser(user.id) }, 'Email verified successfully.');
});

// POST /auth/resend-verification
router.post('/resend-verification', auth(), (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (user.email_verified) return ok(res, { emailVerified: true }, 'Email is already verified.');
  const verifyRaw = randomToken(20);
  db.prepare('UPDATE users SET verification_token_hash=?, verification_expires_at=? WHERE id=?')
    .run(hashToken(verifyRaw), Date.now() + 24 * 36e5, user.id);
  return ok(
    res,
    process.env.SMTP_HOST ? { sent: true } : { sent: true, verificationTokenPreview: verifyRaw },
    'Verification token generated.'
  );
});

// POST /auth/forgot-password
router.post('/forgot-password', (req, res) => {
  const email = normalizeEmail(req.body.email);
  if (!isValidEmail(email)) return fail(res, 400, 'Enter a valid email address.');
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!user) {
    return ok(res, { sent: true }, 'If an account exists for this email, password reset instructions have been sent.');
  }
  const resetRaw = randomToken(20);
  db.prepare('UPDATE users SET reset_token_hash=?, reset_expires_at=? WHERE id=?')
    .run(hashToken(resetRaw), Date.now() + 36e5, user.id);
  auditLog({ actorId: user.id, actorEmail: user.email, action: 'password_reset_requested', entityType: 'user', entityId: user.id });
  return ok(
    res,
    process.env.SMTP_HOST ? { sent: true } : { sent: true, resetTokenPreview: resetRaw },
    'Password reset instructions generated.'
  );
});

// POST /auth/reset-password
router.post('/reset-password', (req, res) => {
  const token = String(req.body.token || '').trim();
  const password = String(req.body.password || '');
  if (!token) return fail(res, 400, 'Reset token is required.');
  if (!isStrongPassword(password)) {
    return fail(res, 400, 'New password must be at least 8 characters and include letters and numbers.');
  }
  const user = db.prepare('SELECT * FROM users WHERE reset_token_hash=?').get(hashToken(token));
  if (!user || user.reset_expires_at < Date.now()) {
    return fail(res, 400, 'Reset token is invalid or expired.');
  }
  db.prepare(`
    UPDATE users SET password=?, reset_token_hash='', reset_expires_at=0 WHERE id=?
  `).run(bcrypt.hashSync(password, 10), user.id);
  db.prepare('UPDATE refresh_tokens SET revoked_at=? WHERE user_id=? AND revoked_at=0').run(Date.now(), user.id);
  auditLog({ actorId: user.id, actorEmail: user.email, action: 'password_reset_completed', entityType: 'user', entityId: user.id });
  return ok(res, { reset: true }, 'Password reset successfully. You can now log in.');
});

module.exports = router;

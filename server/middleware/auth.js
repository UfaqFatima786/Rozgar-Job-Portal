const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { fail } = require('../utils/helpers');

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || 'dev-access-secret-change-me';
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || (ACCESS_SECRET + '_refresh_secret');
const ACCESS_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || process.env.JWT_EXPIRES_IN || '1d';
const REFRESH_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '14d';

const COMPANY_ROLES = new Set(['company_admin', 'recruiter', 'hiring_manager', 'interviewer']);

function isSuperAdmin(userId) {
  return !!db.prepare('SELECT 1 FROM admins WHERE user_id=?').get(userId);
}

function getEffectiveUser(userId) {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if (!user) return null;
  const superAdmin = isSuperAdmin(user.id) || user.role === 'super_admin';
  const membership = db.prepare(`
    SELECT cm.id AS member_id, cm.company_id, cm.role AS company_role, cm.membership_status,
           c.name AS company_name, c.slug AS company_slug, c.verification_status
    FROM company_members cm
    JOIN companies c ON c.id = cm.company_id
    WHERE cm.user_id=? AND cm.membership_status='active'
    ORDER BY cm.id ASC
    LIMIT 1
  `).get(user.id);

  let effectiveRole = user.role;
  if (superAdmin) effectiveRole = 'super_admin';
  else if (membership && COMPANY_ROLES.has(membership.company_role)) {
    effectiveRole = membership.company_role;
  }

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: effectiveRole,
    phone: user.phone || '',
    avatarUrl: user.avatar_url || '',
    accountStatus: user.account_status || 'active',
    emailVerified: !!user.email_verified,
    companyId: membership ? membership.company_id : null,
    companyRole: membership ? membership.company_role : null,
    companyName: membership ? membership.company_name : null,
    companyVerificationStatus: membership ? membership.verification_status : null,
  };
}

function signAccessToken(user) {
  const effective = getEffectiveUser(user.id || user);
  return jwt.sign(
    { id: effective.id, role: effective.role, companyId: effective.companyId },
    ACCESS_SECRET,
    { expiresIn: ACCESS_EXPIRES_IN }
  );
}

function signRefreshToken(user) {
  return jwt.sign({ id: user.id || user, type: 'refresh', jti: crypto.randomUUID() }, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRES_IN });
}

function verifyRefreshToken(token) {
  return jwt.verify(token, REFRESH_SECRET);
}

// auth(true) requires valid JWT; auth(false) optionally attaches user when present
const auth = (required = true) => (req, res, next) => {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    try {
      const payload = jwt.verify(h.slice(7).trim(), ACCESS_SECRET);
      const effective = getEffectiveUser(payload.id);
      if (effective && effective.accountStatus === 'active') {
        req.user = effective;
      } else if (effective && effective.accountStatus === 'suspended' && required) {
        return fail(res, 403, 'Your account has been suspended. Contact support.');
      }
    } catch (e) {
      if (required) return fail(res, 401, 'Invalid or expired access token.');
    }
  }
  if (required && !req.user) {
    return fail(res, 401, 'Authentication required. Please log in.');
  }
  next();
};

const requireRoles = (...allowed) => (req, res, next) => {
  if (!req.user) return fail(res, 401, 'Authentication required.');
  if (!allowed.includes(req.user.role)) {
    return fail(res, 403, 'You do not have permission to perform this action.');
  }
  next();
};

// Backward-compatible helper used by legacy routes if needed
const role = (r) => {
  if (r === 'admin') return requireRoles('super_admin');
  if (r === 'employer') return requireRoles('company_admin', 'recruiter');
  if (r === 'seeker') return requireRoles('candidate');
  return requireRoles(r);
};

function getCompanyMembership(userId, companyId) {
  return db.prepare(`
    SELECT cm.*, c.verification_status, c.name AS company_name
    FROM company_members cm
    JOIN companies c ON c.id = cm.company_id
    WHERE cm.user_id=? AND cm.company_id=? AND cm.membership_status='active'
  `).get(userId, companyId);
}

module.exports = {
  ACCESS_SECRET,
  REFRESH_SECRET,
  COMPANY_ROLES,
  isSuperAdmin,
  getEffectiveUser,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  auth,
  requireRoles,
  role,
  getCompanyMembership,
};

const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const { auth, requireRoles, getCompanyMembership, COMPANY_ROLES } = require('../middleware/auth');
const {
  ok,
  fail,
  sanitizeText,
  normalizeEmail,
  isValidEmail,
  isStrongPassword,
  parseId,
  parseJson,
  slugify,
  auditLog,
  notify,
} = require('../utils/helpers');

const STAFF_INVITE_ROLES = new Set(['company_admin', 'recruiter', 'hiring_manager', 'interviewer']);

// GET /users — Super Admin lists all users; Company Admin lists own company staff
router.get('/users', auth(), requireRoles('super_admin', 'company_admin'), (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const search = sanitizeText(req.query.search || '', 100).toLowerCase();
  const roleFilter = sanitizeText(req.query.role || '', 30);

  let rows;
  if (req.user.role === 'super_admin') {
    rows = db.prepare(`
      SELECT u.id, u.name, u.email, u.role, u.phone, u.avatar_url, u.account_status, u.email_verified, u.created_at,
             c.name AS company_name, cm.role AS company_role
      FROM users u
      LEFT JOIN company_members cm ON cm.user_id = u.id AND cm.membership_status='active'
      LEFT JOIN companies c ON c.id = cm.company_id
      WHERE (@q='' OR lower(u.name) LIKE '%'||@q||'%' OR lower(u.email) LIKE '%'||@q||'%')
        AND (@role='' OR u.role=@role)
      ORDER BY u.created_at DESC
    `).all({ q: search, role: roleFilter });
  } else {
    if (!req.user.companyId) return ok(res, { items: [], total: 0, page, limit, totalPages: 1 });
    rows = db.prepare(`
      SELECT u.id, u.name, u.email, cm.role AS role, u.phone, u.avatar_url, u.account_status, u.email_verified, u.created_at,
             c.name AS company_name, cm.role AS company_role
      FROM company_members cm
      JOIN users u ON u.id = cm.user_id
      JOIN companies c ON c.id = cm.company_id
      WHERE cm.company_id=@cid AND cm.membership_status='active'
        AND (@q='' OR lower(u.name) LIKE '%'||@q||'%' OR lower(u.email) LIKE '%'||@q||'%')
        AND (@role='' OR cm.role=@role)
      ORDER BY cm.joined_at DESC
    `).all({ cid: req.user.companyId, q: search, role: roleFilter });
  }

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const items = rows.slice((page - 1) * limit, page * limit);
  return ok(res, { items, total, page, limit, totalPages });
});

// GET /users/:id — Self or permitted Admin
router.get('/users/:id', auth(), (req, res) => {
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user ID.');
  const isSelf = req.user.id === targetId;
  const isSuper = req.user.role === 'super_admin';
  const sameCompany = req.user.role === 'company_admin' && req.user.companyId
    && !!getCompanyMembership(targetId, req.user.companyId);

  if (!isSelf && !isSuper && !sameCompany) {
    return fail(res, 403, 'You do not have permission to view this user.');
  }

  const u = db.prepare(`
    SELECT id, name, email, role, phone, avatar_url, account_status, email_verified, privacy_settings, notification_prefs, created_at
    FROM users WHERE id=?
  `).get(targetId);
  if (!u) return fail(res, 404, 'User not found.');
  return ok(res, {
    ...u,
    emailVerified: !!u.email_verified,
    privacySettings: parseJson(u.privacy_settings, {}),
    notificationPrefs: parseJson(u.notification_prefs, {}),
  });
});

// PATCH /users/:id — Self or Super Admin (protect role fields!)
router.patch('/users/:id', auth(), (req, res) => {
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user ID.');
  if (req.user.id !== targetId && req.user.role !== 'super_admin') {
    return fail(res, 403, 'You can only update your own account.');
  }
  const existing = db.prepare('SELECT * FROM users WHERE id=?').get(targetId);
  if (!existing) return fail(res, 404, 'User not found.');

  const name = req.body.name !== undefined ? sanitizeText(req.body.name, 100) : existing.name;
  const phone = req.body.phone !== undefined ? sanitizeText(req.body.phone, 30) : existing.phone;
  const avatarUrl = req.body.avatarUrl !== undefined ? sanitizeText(req.body.avatarUrl, 500) : existing.avatar_url;
  const avatarFileId = req.body.avatarFileId !== undefined ? sanitizeText(req.body.avatarFileId, 200) : existing.avatar_file_id;
  const privacySettings = req.body.privacySettings !== undefined
    ? JSON.stringify({ ...parseJson(existing.privacy_settings, {}), ...req.body.privacySettings })
    : existing.privacy_settings;
  const notificationPrefs = req.body.notificationPrefs !== undefined
    ? JSON.stringify({ ...parseJson(existing.notification_prefs, {}), ...req.body.notificationPrefs })
    : existing.notification_prefs;

  if (!name) return fail(res, 400, 'Name cannot be empty.');

  db.prepare(`
    UPDATE users SET name=?, phone=?, avatar_url=?, avatar_file_id=?, privacy_settings=?, notification_prefs=?
    WHERE id=?
  `).run(name, phone, avatarUrl, avatarFileId, privacySettings, notificationPrefs, targetId);

  if (req.body.newPassword) {
    if (!isStrongPassword(req.body.newPassword)) {
      return fail(res, 400, 'New password must be at least 8 characters with letters and numbers.');
    }
    if (req.user.id === targetId && req.body.currentPassword) {
      if (!bcrypt.compareSync(String(req.body.currentPassword), existing.password)) {
        return fail(res, 400, 'Current password is incorrect.');
      }
    }
    db.prepare('UPDATE users SET password=? WHERE id=?').run(bcrypt.hashSync(String(req.body.newPassword), 10), targetId);
  }

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, action: 'user_updated', entityType: 'user', entityId: targetId });
  const updated = db.prepare('SELECT id, name, email, role, phone, avatar_url, account_status, email_verified, privacy_settings, notification_prefs FROM users WHERE id=?').get(targetId);
  return ok(res, {
    ...updated,
    emailVerified: !!updated.email_verified,
    privacySettings: parseJson(updated.privacy_settings, {}),
    notificationPrefs: parseJson(updated.notification_prefs, {}),
  }, 'Profile updated.');
});

// PATCH /users/:id/status — Super Admin or Company Admin (within own company)
router.patch('/users/:id/status', auth(), requireRoles('super_admin', 'company_admin'), (req, res) => {
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid user ID.');
  if (targetId === req.user.id) return fail(res, 400, 'You cannot suspend your own account.');
  const status = String(req.body.accountStatus || req.body.status || '').trim();
  if (!['active', 'suspended'].includes(status)) return fail(res, 400, 'Invalid account status.');

  if (req.user.role === 'company_admin') {
    const member = req.user.companyId && getCompanyMembership(targetId, req.user.companyId);
    if (!member) return fail(res, 403, 'User is not a member of your company.');
  }

  const info = db.prepare('UPDATE users SET account_status=? WHERE id=?').run(status, targetId);
  if (!info.changes) return fail(res, 404, 'User not found.');
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: req.user.companyId || 0, action: `user_status_${status}`, entityType: 'user', entityId: targetId });
  return ok(res, { id: targetId, accountStatus: status }, `Account marked ${status}.`);
});

// POST /companies — Authenticated Candidate submits onboarding request (pending) or Super Admin creates verified company
router.post('/companies', auth(), (req, res) => {
  const name = sanitizeText(req.body.name, 120);
  const description = sanitizeText(req.body.description, 2000);
  const website = sanitizeText(req.body.website || '', 300);
  const industry = sanitizeText(req.body.industry || 'Technology', 80);
  const size = sanitizeText(req.body.size || '11-50', 40);
  const location = sanitizeText(req.body.location || '', 120);
  const logoUrl = sanitizeText(req.body.logoUrl || '', 500);
  const logoFileId = sanitizeText(req.body.logoFileId || '', 200);
  const benefits = Array.isArray(req.body.benefits) ? req.body.benefits.map((b) => sanitizeText(b, 80)).filter(Boolean) : [];
  const socialLinks = req.body.socialLinks && typeof req.body.socialLinks === 'object' ? req.body.socialLinks : {};

  if (!name || !description || !location) {
    return fail(res, 400, 'Company name, description, and location are required.');
  }

  let slug = slugify(name);
  if (db.prepare('SELECT 1 FROM companies WHERE slug=?').get(slug)) {
    slug = `${slug}-${Date.now().toString(36).slice(-4)}`;
  }

  const isSuper = req.user.role === 'super_admin';
  const verificationStatus = isSuper ? 'verified' : 'pending';
  const now = Date.now();

  const info = db.prepare(`
    INSERT INTO companies(name, slug, logo_url, logo_file_id, description, website, industry, size, location, benefits, social_links, verification_status, owner_id, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name,
    slug,
    logoUrl,
    logoFileId,
    description,
    website,
    industry,
    size,
    location,
    JSON.stringify(benefits),
    JSON.stringify(socialLinks),
    verificationStatus,
    req.user.id,
    now
  );
  const companyId = Number(info.lastInsertRowid);

  if (isSuper && req.body.adminEmail && isValidEmail(req.body.adminEmail)) {
    const adminUser = db.prepare('SELECT * FROM users WHERE email=?').get(normalizeEmail(req.body.adminEmail));
    if (adminUser) {
      db.prepare("UPDATE users SET role='company_admin' WHERE id=? AND role='candidate'").run(adminUser.id);
      db.prepare(`
        INSERT OR REPLACE INTO company_members(company_id, user_id, role, invited_by, membership_status, joined_at)
        VALUES(?, ?, 'company_admin', ?, 'active', ?)
      `).run(companyId, adminUser.id, req.user.id, now);
    }
  } else if (!isSuper) {
    // Notify all Super Admins of pending company onboarding request
    const superAdmins = db.prepare("SELECT id FROM users WHERE role='super_admin' OR id IN (SELECT user_id FROM admins)").all();
    for (const sa of superAdmins) {
      notify({
        recipientId: sa.id,
        actorId: req.user.id,
        type: 'company_verification_requested',
        title: 'New Company Verification Request',
        message: `${req.user.name} submitted "${name}" for employer verification.`,
        resourceType: 'company',
        resourceId: companyId,
      });
    }
  }

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId, action: 'company_onboarding_submitted', entityType: 'company', entityId: companyId });
  const company = db.prepare('SELECT * FROM companies WHERE id=?').get(companyId);
  return ok(res, {
    ...company,
    benefits: parseJson(company.benefits, []),
    socialLinks: parseJson(company.social_links, {}),
  }, isSuper ? 'Company created and verified.' : 'Company onboarding submitted for Super Admin verification.', 201);
});

// GET /companies — Public verified company directory
router.get('/companies', (req, res) => {
  const search = sanitizeText(req.query.search || '', 100).toLowerCase();
  const industry = sanitizeText(req.query.industry || '', 80);
  const rows = db.prepare(`
    SELECT c.*,
      (SELECT COUNT(*) FROM jobs j WHERE j.company_id=c.id AND j.status='published') AS open_jobs_count
    FROM companies c
    WHERE c.verification_status='verified'
      AND (@q='' OR lower(c.name) LIKE '%'||@q||'%' OR lower(c.location) LIKE '%'||@q||'%' OR lower(c.industry) LIKE '%'||@q||'%')
      AND (@ind='' OR c.industry=@ind)
    ORDER BY open_jobs_count DESC, c.created_at DESC
  `).all({ q: search, ind: industry });

  return ok(res, rows.map((c) => ({
    ...c,
    benefits: parseJson(c.benefits, []),
    socialLinks: parseJson(c.social_links, {}),
  })));
});

// GET /companies/:id — Public company profile + published jobs
router.get('/companies/:id', auth(false), (req, res) => {
  const companyId = parseId(req.params.id);
  const company = companyId
    ? db.prepare('SELECT * FROM companies WHERE id=?').get(companyId)
    : db.prepare('SELECT * FROM companies WHERE slug=?').get(sanitizeText(req.params.id, 120));
  if (!company) return fail(res, 404, 'Company not found.');

  const canSeeUnverified = req.user && (
    req.user.role === 'super_admin' ||
    company.owner_id === req.user.id ||
    req.user.companyId === company.id
  );
  if (company.verification_status !== 'verified' && !canSeeUnverified) {
    return fail(res, 404, 'Company not found.');
  }

  const jobs = db.prepare(`
    SELECT id, title, location, category, employment_type, workplace_mode, salary_min, salary_max, experience_level, status, deadline, published_at, created_at
    FROM jobs WHERE company_id=? AND status='published' ORDER BY published_at DESC
  `).all(company.id);

  return ok(res, {
    ...company,
    benefits: parseJson(company.benefits, []),
    socialLinks: parseJson(company.social_links, {}),
    jobs,
  });
});

// GET /companies/:companyId/jobs — Public published jobs for a company (or all jobs for that company's staff)
router.get('/companies/:companyId/jobs', auth(false), (req, res) => {
  const companyId = parseId(req.params.companyId);
  if (!companyId) return fail(res, 400, 'Invalid company ID.');
  const company = db.prepare('SELECT * FROM companies WHERE id=?').get(companyId);
  if (!company) return fail(res, 404, 'Company not found.');

  const isStaff = req.user && (req.user.role === 'super_admin' || req.user.companyId === companyId);
  const rows = db.prepare(`
    SELECT j.*,
      (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicants_count
    FROM jobs j
    WHERE j.company_id=? ${isStaff ? '' : "AND j.status='published'"}
    ORDER BY j.created_at DESC
  `).all(companyId);

  return ok(res, rows.map((r) => ({
    ...r,
    requirements: parseJson(r.requirements, []),
    skills: parseJson(r.skills, []),
  })));
});

// PATCH /companies/:id — Company Admin updates own company details
router.patch('/companies/:id', auth(), requireRoles('company_admin', 'super_admin'), (req, res) => {
  const companyId = parseId(req.params.id);
  if (!companyId) return fail(res, 400, 'Invalid company ID.');
  if (req.user.role !== 'super_admin' && req.user.companyId !== companyId) {
    return fail(res, 403, 'You can only update your own company.');
  }
  const existing = db.prepare('SELECT * FROM companies WHERE id=?').get(companyId);
  if (!existing) return fail(res, 404, 'Company not found.');

  const name = req.body.name !== undefined ? sanitizeText(req.body.name, 120) : existing.name;
  const description = req.body.description !== undefined ? sanitizeText(req.body.description, 2000) : existing.description;
  const website = req.body.website !== undefined ? sanitizeText(req.body.website, 300) : existing.website;
  const industry = req.body.industry !== undefined ? sanitizeText(req.body.industry, 80) : existing.industry;
  const size = req.body.size !== undefined ? sanitizeText(req.body.size, 40) : existing.size;
  const location = req.body.location !== undefined ? sanitizeText(req.body.location, 120) : existing.location;
  const logoUrl = req.body.logoUrl !== undefined ? sanitizeText(req.body.logoUrl, 500) : existing.logo_url;
  const logoFileId = req.body.logoFileId !== undefined ? sanitizeText(req.body.logoFileId, 200) : existing.logo_file_id;
  const benefits = req.body.benefits !== undefined
    ? JSON.stringify(Array.isArray(req.body.benefits) ? req.body.benefits.map((b) => sanitizeText(b, 80)).filter(Boolean) : [])
    : existing.benefits;
  const socialLinks = req.body.socialLinks !== undefined
    ? JSON.stringify(req.body.socialLinks || {})
    : existing.social_links;

  db.prepare(`
    UPDATE companies SET name=?, description=?, website=?, industry=?, size=?, location=?, logo_url=?, logo_file_id=?, benefits=?, social_links=?
    WHERE id=?
  `).run(name, description, website, industry, size, location, logoUrl, logoFileId, benefits, socialLinks, companyId);

  // Sync company display name on jobs
  db.prepare('UPDATE jobs SET company=? WHERE company_id=?').run(name, companyId);

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId, action: 'company_updated', entityType: 'company', entityId: companyId });
  const updated = db.prepare('SELECT * FROM companies WHERE id=?').get(companyId);
  return ok(res, {
    ...updated,
    benefits: parseJson(updated.benefits, []),
    socialLinks: parseJson(updated.social_links, {}),
  }, 'Company profile updated.');
});

// POST /companies/:id/members/invite — Company Admin invites staff with an allowed role
router.post('/companies/:id/members/invite', auth(), requireRoles('company_admin', 'super_admin'), (req, res) => {
  const companyId = parseId(req.params.id);
  if (!companyId) return fail(res, 400, 'Invalid company ID.');
  if (req.user.role !== 'super_admin' && req.user.companyId !== companyId) {
    return fail(res, 403, 'You can only invite staff to your own company.');
  }
  const company = db.prepare('SELECT * FROM companies WHERE id=?').get(companyId);
  if (!company) return fail(res, 404, 'Company not found.');

  const email = normalizeEmail(req.body.email);
  const name = sanitizeText(req.body.name || 'Team Member', 100);
  const staffRole = String(req.body.role || '').trim();
  const tempPassword = String(req.body.password || 'Rozgaar@123');

  if (!isValidEmail(email)) return fail(res, 400, 'Enter a valid staff email address.');
  if (!STAFF_INVITE_ROLES.has(staffRole)) {
    return fail(res, 400, 'Allowed company roles are company_admin, recruiter, hiring_manager, or interviewer.');
  }

  const now = Date.now();
  let user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  let createdNew = false;

  if (!user) {
    if (!isStrongPassword(tempPassword)) {
      return fail(res, 400, 'Temporary password must be at least 8 characters with letters and numbers.');
    }
    const info = db.prepare(`
      INSERT INTO users(name, email, password, role, account_status, email_verified, created_at)
      VALUES(?, ?, ?, ?, 'active', 1, ?)
    `).run(name || email.split('@')[0], email, bcrypt.hashSync(tempPassword, 10), staffRole, now);
    user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
    createdNew = true;
  } else {
    if (user.role === 'super_admin') {
      return fail(res, 400, 'Cannot assign a Platform Super Admin as company staff.');
    }
    const otherMembership = db.prepare("SELECT company_id FROM company_members WHERE user_id=? AND company_id!=? AND membership_status='active'").get(user.id, companyId);
    if (otherMembership) {
      return fail(res, 409, 'This user is already an active member of another company.');
    }
    db.prepare('UPDATE users SET role=? WHERE id=?').run(staffRole, user.id);
  }

  db.prepare(`
    INSERT INTO company_members(company_id, user_id, role, invited_by, membership_status, joined_at)
    VALUES(?, ?, ?, ?, 'active', ?)
    ON CONFLICT(company_id, user_id) DO UPDATE SET role=excluded.role, membership_status='active', invited_by=excluded.invited_by
  `).run(companyId, user.id, staffRole, req.user.id, now);

  notify({
    recipientId: user.id,
    actorId: req.user.id,
    type: 'company_invite',
    title: `Added to ${company.name}`,
    message: `You have been assigned the ${staffRole.replace('_', ' ')} role at ${company.name}.`,
    resourceType: 'company',
    resourceId: companyId,
  });

  auditLog({
    actorId: req.user.id,
    actorEmail: req.user.email,
    companyId,
    action: 'company_member_invited',
    entityType: 'company_member',
    entityId: user.id,
    metadata: { role: staffRole, email },
  });

  return ok(res, {
    userId: user.id,
    name: user.name,
    email: user.email,
    role: staffRole,
    createdNew,
  }, `Staff member ${createdNew ? 'created and ' : ''}added as ${staffRole}.`, 201);
});

// GET /companies/:id/members — List company members and roles
router.get('/companies/:id/members', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager', 'super_admin'), (req, res) => {
  const companyId = parseId(req.params.id);
  if (!companyId) return fail(res, 400, 'Invalid company ID.');
  if (req.user.role !== 'super_admin' && req.user.companyId !== companyId) {
    return fail(res, 403, 'You can only view members of your own company.');
  }
  const members = db.prepare(`
    SELECT cm.id, cm.company_id, cm.user_id, cm.role, cm.membership_status, cm.joined_at,
           u.name, u.email, u.account_status, u.avatar_url
    FROM company_members cm
    JOIN users u ON u.id = cm.user_id
    WHERE cm.company_id=? AND cm.membership_status!='removed'
    ORDER BY cm.joined_at ASC
  `).all(companyId);
  return ok(res, members);
});

// PATCH /companies/:id/members/:memberId/role — Company Admin changes staff role
router.patch('/companies/:id/members/:memberId/role', auth(), requireRoles('company_admin', 'super_admin'), (req, res) => {
  const companyId = parseId(req.params.id);
  const memberId = parseId(req.params.memberId);
  const newRole = String(req.body.role || '').trim();
  if (!companyId || !memberId) return fail(res, 400, 'Invalid ID.');
  if (req.user.role !== 'super_admin' && req.user.companyId !== companyId) {
    return fail(res, 403, 'You can only manage your own company members.');
  }
  if (!COMPANY_ROLES.has(newRole)) {
    return fail(res, 400, 'Invalid company role.');
  }

  const member = db.prepare('SELECT * FROM company_members WHERE id=? AND company_id=?').get(memberId, companyId);
  if (!member) return fail(res, 404, 'Member not found.');
  if (member.user_id === req.user.id && newRole !== 'company_admin' && req.user.role !== 'super_admin') {
    return fail(res, 400, 'You cannot downgrade your own Company Admin role.');
  }

  db.prepare('UPDATE company_members SET role=? WHERE id=?').run(newRole, memberId);
  db.prepare('UPDATE users SET role=? WHERE id=?').run(newRole, member.user_id);

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId, action: 'company_member_role_changed', entityType: 'company_member', entityId: memberId, metadata: { newRole } });
  return ok(res, { id: memberId, role: newRole }, 'Member role updated.');
});

// DELETE /companies/:id/members/:memberId — Company Admin removes member
router.delete('/companies/:id/members/:memberId', auth(), requireRoles('company_admin', 'super_admin'), (req, res) => {
  const companyId = parseId(req.params.id);
  const memberId = parseId(req.params.memberId);
  if (!companyId || !memberId) return fail(res, 400, 'Invalid ID.');
  if (req.user.role !== 'super_admin' && req.user.companyId !== companyId) {
    return fail(res, 403, 'You can only manage your own company members.');
  }
  const member = db.prepare('SELECT * FROM company_members WHERE id=? AND company_id=?').get(memberId, companyId);
  if (!member) return fail(res, 404, 'Member not found.');
  if (member.user_id === req.user.id) return fail(res, 400, 'You cannot remove yourself.');

  db.prepare("UPDATE company_members SET membership_status='removed' WHERE id=?").run(memberId);
  db.prepare("UPDATE users SET role='candidate' WHERE id=?").run(member.user_id);
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId, action: 'company_member_removed', entityType: 'company_member', entityId: memberId });
  return ok(res, { removed: true }, 'Member removed from company.');
});

module.exports = router;

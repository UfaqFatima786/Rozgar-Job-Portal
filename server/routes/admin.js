const router = require('express').Router();
const db = require('../db');
const { auth, requireRoles } = require('../middleware/auth');
const { ok, fail, parseId, parseJson, sanitizeText, auditLog, notify, matchJobAlertsForJob } = require('../utils/helpers');

// GET /admin/companies/pending (plus optional ?status=all)
router.get('/companies/pending', auth(), requireRoles('super_admin'), (req, res) => {
  const status = sanitizeText(req.query.status || 'pending', 30);
  const rows = status === 'all'
    ? db.prepare(`
        SELECT c.*, u.name AS owner_name, u.email AS owner_email
        FROM companies c LEFT JOIN users u ON u.id = c.owner_id
        ORDER BY c.created_at DESC
      `).all()
    : db.prepare(`
        SELECT c.*, u.name AS owner_name, u.email AS owner_email
        FROM companies c LEFT JOIN users u ON u.id = c.owner_id
        WHERE c.verification_status='pending'
        ORDER BY c.created_at DESC
      `).all();

  return ok(res, rows.map((c) => ({
    ...c,
    benefits: parseJson(c.benefits, []),
    socialLinks: parseJson(c.social_links, {}),
  })));
});

// PATCH /admin/companies/:id/verification — Approve / reject / suspend company
router.patch('/companies/:id/verification', auth(), requireRoles('super_admin'), (req, res) => {
  const companyId = parseId(req.params.id);
  const status = String(req.body.status || req.body.verificationStatus || '').trim();
  const reason = sanitizeText(req.body.reason || '', 500);
  if (!companyId) return fail(res, 400, 'Invalid company ID.');
  if (!['verified', 'rejected', 'suspended', 'pending'].includes(status)) {
    return fail(res, 400, 'Invalid verification status.');
  }

  const company = db.prepare('SELECT * FROM companies WHERE id=?').get(companyId);
  if (!company) return fail(res, 404, 'Company not found.');

  db.prepare('UPDATE companies SET verification_status=?, verification_reason=? WHERE id=?')
    .run(status, reason, companyId);

  if (status === 'verified' && company.owner_id) {
    const owner = db.prepare('SELECT * FROM users WHERE id=?').get(company.owner_id);
    if (owner && owner.role === 'candidate') {
      db.prepare("UPDATE users SET role='company_admin' WHERE id=?").run(owner.id);
    }
    db.prepare(`
      INSERT INTO company_members(company_id, user_id, role, invited_by, membership_status, joined_at)
      VALUES(?, ?, 'company_admin', ?, 'active', ?)
      ON CONFLICT(company_id, user_id) DO UPDATE SET role='company_admin', membership_status='active'
    `).run(companyId, company.owner_id, req.user.id, Date.now());
  }

  if (company.owner_id) {
    notify({
      recipientId: company.owner_id,
      actorId: req.user.id,
      type: 'company_verification',
      title: `Company ${status === 'verified' ? 'Verified' : 'Update'}: ${company.name}`,
      message: status === 'verified'
        ? `Your company "${company.name}" has been verified. You can now log in as Company Admin and publish jobs.`
        : `Company status changed to ${status}. ${reason}`,
      resourceType: 'company',
      resourceId: companyId,
    });
  }

  auditLog({
    actorId: req.user.id,
    actorEmail: req.user.email,
    companyId,
    action: `company_verification_${status}`,
    entityType: 'company',
    entityId: companyId,
    metadata: { reason },
  });

  return ok(res, { id: companyId, verificationStatus: status, reason }, `Company marked ${status}.`);
});

// GET /admin/jobs/reported
router.get('/jobs/reported', auth(), requireRoles('super_admin'), (req, res) => {
  const rows = db.prepare(`
    SELECT r.*, j.title AS job_title, j.company, j.status AS job_status, u.name AS reporter_name, u.email AS reporter_email
    FROM job_reports r
    JOIN jobs j ON j.id = r.job_id
    JOIN users u ON u.id = r.reporter_id
    ORDER BY r.created_at DESC
  `).all();
  return ok(res, rows);
});

// GET /admin/jobs/pending — Jobs awaiting moderation approval
router.get('/jobs/pending', auth(), requireRoles('super_admin'), (req, res) => {
  const rows = db.prepare(`
    SELECT j.*, c.verification_status
    FROM jobs j LEFT JOIN companies c ON c.id = j.company_id
    WHERE j.status IN ('pending_approval','rejected','paused')
    ORDER BY j.created_at DESC
  `).all();
  return ok(res, rows);
});

// PATCH /admin/jobs/:id/moderation — Approve, reject, hide (archive), or restore a job
router.patch('/jobs/:id/moderation', auth(), requireRoles('super_admin'), (req, res) => {
  const jobId = parseId(req.params.id);
  const action = String(req.body.action || '').trim().toLowerCase();
  const reason = sanitizeText(req.body.reason || '', 500);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  if (!['approve', 'reject', 'hide', 'restore'].includes(action)) {
    return fail(res, 400, 'Moderation action must be approve, reject, hide, or restore.');
  }

  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');

  const statusMap = { approve: 'published', restore: 'published', reject: 'rejected', hide: 'archived' };
  const nextStatus = statusMap[action];
  const pubAt = nextStatus === 'published' ? (job.published_at || Date.now()) : job.published_at;

  db.prepare('UPDATE jobs SET status=?, moderation_reason=?, published_at=? WHERE id=?')
    .run(nextStatus, reason, pubAt, jobId);

  if (['approve', 'hide', 'reject'].includes(action)) {
    db.prepare("UPDATE job_reports SET status='actioned', reviewed_by=?, review_note=? WHERE job_id=? AND status='open'")
      .run(req.user.id, reason || action, jobId);
  }

  const updated = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (nextStatus === 'published') matchJobAlertsForJob(updated);

  if (job.created_by) {
    notify({
      recipientId: job.created_by,
      actorId: req.user.id,
      type: 'job_moderation',
      title: `Job Moderation: ${job.title}`,
      message: `Your job post "${job.title}" was ${action}d by platform moderation. ${reason}`,
      resourceType: 'job',
      resourceId: jobId,
    });
  }

  auditLog({
    actorId: req.user.id,
    actorEmail: req.user.email,
    companyId: job.company_id || 0,
    action: `job_moderation_${action}`,
    entityType: 'job',
    entityId: jobId,
    metadata: { reason },
  });

  return ok(res, { id: jobId, status: nextStatus, reason }, `Job ${action}d.`);
});

// GET /admin/users
router.get('/users', auth(), requireRoles('super_admin'), (req, res) => {
  const search = sanitizeText(req.query.search || '', 100).toLowerCase();
  const roleFilter = sanitizeText(req.query.role || '', 40);
  const rows = db.prepare(`
    SELECT u.id, u.name, u.email, u.role, u.account_status, u.email_verified, u.created_at,
           c.name AS company_name
    FROM users u
    LEFT JOIN company_members cm ON cm.user_id = u.id AND cm.membership_status='active'
    LEFT JOIN companies c ON c.id = cm.company_id
    WHERE (@q='' OR lower(u.name) LIKE '%'||@q||'%' OR lower(u.email) LIKE '%'||@q||'%')
      AND (@r='' OR u.role=@r)
    ORDER BY u.created_at DESC
  `).all({ q: search, r: roleFilter });
  return ok(res, rows);
});

// GET /admin/audit-logs
router.get('/audit-logs', auth(), requireRoles('super_admin'), (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const rows = db.prepare(`
    SELECT a.*, c.name AS company_name
    FROM audit_logs a LEFT JOIN companies c ON c.id = a.company_id
    ORDER BY a.created_at DESC LIMIT ?
  `).all(limit);
  return ok(res, rows.map((r) => ({ ...r, metadata: parseJson(r.metadata, {}) })));
});

// Categories & Skills management
router.post('/categories', auth(), requireRoles('super_admin'), (req, res) => {
  const name = sanitizeText(req.body.name, 60);
  const skills = Array.isArray(req.body.skills)
    ? req.body.skills.map((s) => sanitizeText(s, 40)).filter(Boolean)
    : String(req.body.skills || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!name) return fail(res, 400, 'Category name is required.');
  db.prepare(`
    INSERT INTO categories(name, skills, created_at) VALUES(?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET skills=excluded.skills
  `).run(name, JSON.stringify(skills), Date.now());
  return ok(res, { name, skills }, 'Category saved.', 201);
});

router.delete('/categories/:id', auth(), requireRoles('super_admin'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid category ID.');
  db.prepare('DELETE FROM categories WHERE id=?').run(id);
  return ok(res, { deleted: true }, 'Category removed.');
});

// Platform settings
router.get('/settings', auth(), requireRoles('super_admin'), (req, res) => {
  const rows = db.prepare('SELECT key, value FROM platform_settings').all();
  const obj = {};
  rows.forEach((r) => { obj[r.key] = r.value; });
  return ok(res, obj);
});

router.patch('/settings', auth(), requireRoles('super_admin'), (req, res) => {
  const allowedKeys = ['require_email_verification', 'require_job_moderation', 'allow_application_withdraw', 'max_resume_size_mb'];
  const upsert = db.prepare('INSERT INTO platform_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  for (const key of allowedKeys) {
    if (req.body[key] !== undefined) {
      upsert.run(key, String(req.body[key]));
    }
  }
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, action: 'platform_settings_updated', entityType: 'settings' });
  const rows = db.prepare('SELECT key, value FROM platform_settings').all();
  const obj = {};
  rows.forEach((r) => { obj[r.key] = r.value; });
  return ok(res, obj, 'Platform settings updated.');
});

// Legacy /api/admin/dashboard compatibility
router.get('/dashboard', auth(), requireRoles('super_admin'), (req, res) => {
  const now = Date.now();
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  const sevenDaysAgo = today.getTime() - 6 * 864e5;
  const totals = {
    users: db.prepare('SELECT COUNT(*) AS count FROM users').get().count,
    jobs: db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count,
    applications: db.prepare('SELECT COUNT(*) AS count FROM applications').get().count,
    companies: db.prepare('SELECT COUNT(*) AS count FROM companies').get().count,
    applicationsLast7Days: db.prepare('SELECT COUNT(*) AS count FROM applications WHERE created_at>=?').get(sevenDaysAgo).count,
    jobsLast7Days: db.prepare('SELECT COUNT(*) AS count FROM jobs WHERE created_at>=?').get(sevenDaysAgo).count,
  };
  const applicationCounts = db.prepare(`SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS count FROM applications WHERE created_at>=? GROUP BY day`).all(sevenDaysAgo);
  const applicationMap = new Map(applicationCounts.map((r) => [r.day, r.count]));
  const applicationsByDay = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(now - (6 - i) * 864e5).toISOString().slice(0, 10);
    return { day: date, count: applicationMap.get(date) || 0 };
  });
  return res.json({
    totals,
    applicationsByDay,
    jobsByCategory: db.prepare('SELECT category AS label, COUNT(*) AS count FROM jobs GROUP BY category ORDER BY count DESC').all(),
    jobsByType: db.prepare('SELECT employment_type AS label, COUNT(*) AS count FROM jobs GROUP BY employment_type ORDER BY count DESC').all(),
    usersByRole: db.prepare('SELECT role AS label, COUNT(*) AS count FROM users GROUP BY role ORDER BY count DESC').all(),
    recentJobs: db.prepare('SELECT id,title,company,location,category,employment_type AS type,created_at FROM jobs ORDER BY created_at DESC LIMIT 5').all(),
    recentApplications: db.prepare('SELECT a.name, j.title, j.company, a.created_at FROM applications a JOIN jobs j ON j.id=a.job_id ORDER BY a.created_at DESC LIMIT 5').all(),
  });
});

module.exports = router;

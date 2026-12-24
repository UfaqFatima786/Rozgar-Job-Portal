const router = require('express').Router();
const db = require('../db');
const { auth, requireRoles } = require('../middleware/auth');
const { ok, fail, parseId, parseJson, sanitizeText } = require('../utils/helpers');

// GET /candidate/saved-jobs
router.get('/candidate/saved-jobs', auth(), requireRoles('candidate'), (req, res) => {
  const rows = db.prepare(`
    SELECT j.*, s.created_at AS saved_at,
      EXISTS(SELECT 1 FROM applications a WHERE a.job_id=j.id AND a.user_id=?) AS applied,
      1 AS saved
    FROM saved s
    JOIN jobs j ON j.id = s.job_id
    WHERE s.user_id=?
    ORDER BY s.created_at DESC
  `).all(req.user.id, req.user.id);

  return ok(res, rows.map((r) => ({
    ...r,
    requirements: parseJson(r.requirements, []),
    skills: parseJson(r.skills, []),
    applied: !!r.applied,
    saved: true,
  })));
});

// POST /job-alerts
router.post('/job-alerts', auth(), requireRoles('candidate'), (req, res) => {
  const name = sanitizeText(req.body.name || 'Custom Job Alert', 100);
  const keywords = sanitizeText(req.body.keywords || '', 120);
  const location = sanitizeText(req.body.location || '', 80);
  const category = sanitizeText(req.body.category || '', 60);
  const employmentType = sanitizeText(req.body.employmentType || '', 40);
  const workplaceMode = sanitizeText(req.body.workplaceMode || '', 40);
  const experienceLevel = sanitizeText(req.body.experienceLevel || '', 40);
  const salaryMin = Math.max(0, Number(req.body.salaryMin) || 0);
  const frequency = ['instant', 'daily', 'weekly'].includes(req.body.frequency) ? req.body.frequency : 'instant';

  if (!keywords && !location && !category && !employmentType && !workplaceMode && !salaryMin) {
    return fail(res, 400, 'Specify at least one search filter or keyword for your job alert.');
  }

  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO job_alerts(candidate_id, name, keywords, location, category, employment_type, workplace_mode, experience_level, salary_min, frequency, is_active, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(req.user.id, name, keywords, location, category, employmentType, workplaceMode, experienceLevel, salaryMin, frequency, now);

  const created = db.prepare('SELECT * FROM job_alerts WHERE id=?').get(info.lastInsertRowid);
  return ok(res, { ...created, isActive: !!created.is_active }, 'Job alert created.', 201);
});

// GET /job-alerts
router.get('/job-alerts', auth(), requireRoles('candidate'), (req, res) => {
  const rows = db.prepare('SELECT * FROM job_alerts WHERE candidate_id=? ORDER BY created_at DESC').all(req.user.id);
  return ok(res, rows.map((r) => ({ ...r, isActive: !!r.is_active })));
});

// PATCH /job-alerts/:id
router.patch('/job-alerts/:id', auth(), requireRoles('candidate'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid alert ID.');
  const alert = db.prepare('SELECT * FROM job_alerts WHERE id=? AND candidate_id=?').get(id, req.user.id);
  if (!alert) return fail(res, 404, 'Job alert not found.');

  const name = req.body.name !== undefined ? sanitizeText(req.body.name, 100) : alert.name;
  const frequency = ['instant', 'daily', 'weekly'].includes(req.body.frequency) ? req.body.frequency : alert.frequency;
  const isActive = req.body.isActive !== undefined ? (req.body.isActive ? 1 : 0) : alert.is_active;

  db.prepare('UPDATE job_alerts SET name=?, frequency=?, is_active=? WHERE id=?').run(name, frequency, isActive, id);
  const updated = db.prepare('SELECT * FROM job_alerts WHERE id=?').get(id);
  return ok(res, { ...updated, isActive: !!updated.is_active }, 'Job alert updated.');
});

// DELETE /job-alerts/:id
router.delete('/job-alerts/:id', auth(), requireRoles('candidate'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid alert ID.');
  const info = db.prepare('DELETE FROM job_alerts WHERE id=? AND candidate_id=?').run(id, req.user.id);
  if (!info.changes) return fail(res, 404, 'Job alert not found.');
  return ok(res, { deleted: true }, 'Job alert deleted.');
});

module.exports = router;

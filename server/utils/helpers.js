const crypto = require('crypto');
const db = require('../db');

function ok(res, data = null, message = 'OK', status = 200) {
  return res.status(status).json({ success: true, message, data });
}

function fail(res, status = 400, message = 'Request failed', errors = []) {
  return res.status(status).json({ success: false, message, error: message, errors });
}

function parseJson(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sanitizeText(val, maxLen = 5000) {
  return String(val ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));
}

function isStrongPassword(password) {
  const s = String(password || '');
  return s.length >= 8 && /[A-Za-z]/.test(s) && /\d/.test(s);
}

function parseId(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'company';
}

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM platform_settings WHERE key=?').get(key);
  return row ? row.value : fallback;
}

function auditLog({ actorId = null, actorEmail = '', companyId = 0, action, entityType, entityId = 0, metadata = {} }) {
  try {
    db.prepare(`
      INSERT INTO audit_logs(actor_id, actor_email, company_id, action, entity_type, entity_id, metadata, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `).run(actorId, actorEmail, companyId || 0, action, entityType, entityId || 0, JSON.stringify(metadata || {}), Date.now());
  } catch (e) {
    // Audit logging must not break primary flow
  }
}

function notify({ recipientId, actorId = null, type, title = '', message, resourceType = '', resourceId = 0 }) {
  if (!recipientId) return;
  try {
    db.prepare(`
      INSERT INTO notifications(recipient_id, actor_id, type, title, message, resource_type, resource_id, is_read, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(recipientId, actorId, type, title, message, resourceType, resourceId || 0, Date.now());
  } catch (e) {
    // Non-fatal notification insert
  }
}

function getAllTaxonomySkills() {
  const rows = db.prepare('SELECT skills FROM categories').all();
  const set = new Set([
    'React', 'JavaScript', 'TypeScript', 'Node.js', 'Express', 'MongoDB', 'SQL', 'HTML', 'CSS',
    'Python', 'Java', 'Tailwind CSS', 'Figma', 'UI/UX', 'SEO', 'Git', 'REST API', 'Docker',
    'Accounting', 'Excel', 'Sales', 'CRM', 'Marketing', 'Communication', 'Project Management',
  ]);
  for (const r of rows) {
    for (const s of parseJson(r.skills, [])) set.add(s);
  }
  return Array.from(set);
}

function extractSkillsFromText(text) {
  const hay = String(text || '').toLowerCase();
  if (!hay.trim()) return [];
  const skills = getAllTaxonomySkills();
  return skills.filter((skill) => {
    const escaped = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, 'i').test(hay);
  });
}

function matchJobAlertsForJob(job) {
  if (!job || job.status !== 'published') return 0;
  const alerts = db.prepare('SELECT * FROM job_alerts WHERE is_active=1').all();
  let matched = 0;
  const jobText = `${job.title} ${job.company} ${job.description} ${job.skills || ''}`.toLowerCase();
  const jobPay = Number(job.salary_max || job.pay || 0);

  for (const a of alerts) {
    if (a.category && a.category !== job.category) continue;
    if (a.employment_type && a.employment_type !== (job.employment_type || job.type)) continue;
    if (a.workplace_mode && a.workplace_mode !== job.workplace_mode) continue;
    if (a.experience_level && a.experience_level !== job.experience_level) continue;
    if (a.location && !String(job.location || '').toLowerCase().includes(a.location.toLowerCase())) continue;
    if (a.salary_min && jobPay < Number(a.salary_min)) continue;
    if (a.keywords) {
      const words = a.keywords.toLowerCase().split(/[\s,]+/).filter(Boolean);
      if (words.length && !words.some((w) => jobText.includes(w))) continue;
    }

    notify({
      recipientId: a.candidate_id,
      actorId: job.created_by || null,
      type: 'job_alert',
      title: `Job Alert Match: ${a.name}`,
      message: `New ${job.workplace_mode} role "${job.title}" at ${job.company} (${job.location}) matches your alert.`,
      resourceType: 'job',
      resourceId: job.id,
    });
    db.prepare('UPDATE job_alerts SET last_notified_at=? WHERE id=?').run(Date.now(), a.id);
    matched++;
  }
  return matched;
}

module.exports = {
  ok,
  fail,
  parseJson,
  sanitizeText,
  normalizeEmail,
  isValidEmail,
  isStrongPassword,
  parseId,
  hashToken,
  randomToken,
  slugify,
  getSetting,
  auditLog,
  notify,
  getAllTaxonomySkills,
  extractSkillsFromText,
  matchJobAlertsForJob,
};

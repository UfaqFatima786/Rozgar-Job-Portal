const router = require('express').Router();
const db = require('../db');
const { auth } = require('../middleware/auth');

router.get('/', auth(), (req, res) => {
  if (req.user.role === 'candidate') {
    const applications = db.prepare(`
      SELECT a.id, a.created_at, a.status, j.id AS job_id, j.title, j.company
      FROM applications a JOIN jobs j ON j.id=a.job_id
      WHERE a.user_id=? ORDER BY a.created_at DESC
    `).all(req.user.id);
    return res.json({ applications });
  }
  const jobs = db.prepare('SELECT * FROM jobs WHERE company_id=? OR employer_id=? ORDER BY created_at DESC')
    .all(req.user.companyId || 0, req.user.id);
  const q = db.prepare('SELECT id, name, email, note, status FROM applications WHERE job_id=? ORDER BY created_at DESC');
  return res.json({ jobs: jobs.map((j) => ({ ...j, applicants: q.all(j.id) })) });
});

module.exports = router;

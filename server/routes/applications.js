const router = require('express').Router();
const db = require('../db');
const { auth, requireRoles } = require('../middleware/auth');
const {
  ok,
  fail,
  parseId,
  parseJson,
  sanitizeText,
  getSetting,
  auditLog,
  notify,
} = require('../utils/helpers');

const VALID_STAGES = [
  'Applied',
  'Under Review',
  'Shortlisted',
  'Interview',
  'Assessment',
  'Offered',
  'Hired',
  'Rejected',
  'Withdrawn',
];

const ALLOWED_TRANSITIONS = {
  Applied: ['Under Review', 'Shortlisted', 'Interview', 'Assessment', 'Rejected'],
  'Under Review': ['Shortlisted', 'Interview', 'Assessment', 'Offered', 'Rejected'],
  Shortlisted: ['Under Review', 'Interview', 'Assessment', 'Offered', 'Rejected'],
  Interview: ['Shortlisted', 'Assessment', 'Offered', 'Hired', 'Rejected'],
  Assessment: ['Shortlisted', 'Interview', 'Offered', 'Hired', 'Rejected'],
  Offered: ['Hired', 'Rejected'],
  Hired: [],
  Rejected: ['Under Review', 'Shortlisted'],
  Withdrawn: [],
};

function canCompanyAccessApp(user, appRow) {
  if (!user || !appRow) return false;
  if (user.role === 'super_admin') return true;
  if (['company_admin', 'recruiter', 'hiring_manager'].includes(user.role)) {
    return user.companyId && user.companyId === appRow.company_id;
  }
  if (user.role === 'interviewer') {
    return !!db.prepare(`
      SELECT 1 FROM interviews i
      JOIN interview_panel ip ON ip.interview_id = i.id
      WHERE i.application_id=? AND ip.interviewer_id=?
    `).get(appRow.id, user.id);
  }
  return false;
}

// GET /candidate/applications — Candidate lists own applications
router.get('/candidate/applications', auth(), requireRoles('candidate'), (req, res) => {
  const rows = db.prepare(`
    SELECT a.id, a.job_id, a.name, a.email, a.resume_id, a.resume_url, a.resume_name,
           a.cover_letter, a.note, a.status, a.source, a.created_at, a.updated_at,
           j.title AS job_title, j.company, j.company_id, j.location, j.employment_type, j.workplace_mode,
           j.salary_min, j.salary_max
    FROM applications a
    JOIN jobs j ON j.id = a.job_id
    WHERE a.user_id=?
    ORDER BY a.created_at DESC
  `).all(req.user.id);
  return ok(res, rows);
});

// GET /jobs/:jobId/applications — Company staff lists applicants for a job with filters
router.get('/jobs/:jobId/applications', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager', 'super_admin'), (req, res) => {
  const jobId = parseId(req.params.jobId);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (req.user.role !== 'super_admin' && job.company_id !== req.user.companyId) {
    return fail(res, 403, 'You do not have permission to view applicants for this company.');
  }

  const statusFilter = sanitizeText(req.query.status || '', 40);
  const search = sanitizeText(req.query.search || '', 100).toLowerCase();

  const rows = db.prepare(`
    SELECT a.*, cp.headline AS candidate_headline, cp.skills AS candidate_skills,
           (SELECT COUNT(*) FROM interviews i WHERE i.application_id=a.id AND i.status!='Cancelled') AS interviews_count
    FROM applications a
    LEFT JOIN candidate_profiles cp ON cp.user_id = a.user_id
    WHERE a.job_id=@jobId
      AND (@status='' OR a.status=@status)
      AND (@q='' OR lower(a.name||' '||a.email||' '||COALESCE(cp.headline,'')) LIKE '%'||@q||'%')
    ORDER BY a.updated_at DESC, a.created_at DESC
  `).all({ jobId, status: statusFilter, q: search });

  return ok(res, rows.map((r) => ({
    ...r,
    answers: parseJson(r.answers, []),
    candidateSkills: parseJson(r.candidate_skills, []),
  })));
});

// GET /applications/:id — Candidate owner OR authorized company staff (strips internal notes & feedback for candidate!)
router.get('/applications/:id', auth(), (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return fail(res, 400, 'Invalid application ID.');
  const appRow = db.prepare(`
    SELECT a.*, j.title AS job_title, j.company, j.company_id, j.location, j.employment_type, j.workplace_mode
    FROM applications a
    JOIN jobs j ON j.id = a.job_id
    WHERE a.id=?
  `).get(appId);
  if (!appRow) return fail(res, 404, 'Application not found.');

  const isCandidateOwner = req.user.id === appRow.user_id;
  const isStaff = canCompanyAccessApp(req.user, appRow);
  if (!isCandidateOwner && !isStaff) {
    return fail(res, 403, 'You do not have permission to access this application.');
  }

  const timeline = db.prepare(`
    SELECT id, actor_name, actor_role, previous_status, new_status, note, created_at
    FROM application_events WHERE application_id=? ORDER BY created_at ASC
  `).all(appId);

  const interviews = db.prepare(`
    SELECT id, scheduled_at, duration_minutes, timezone, type, meeting_url, location, status, created_at
    FROM interviews WHERE application_id=? ORDER BY scheduled_at ASC
  `).all(appId);

  const result = {
    ...appRow,
    answers: parseJson(appRow.answers, []),
    timeline,
    interviews,
  };

  if (isStaff && !isCandidateOwner) {
    const profile = db.prepare('SELECT headline, summary, skills, education, experience, portfolio_links FROM candidate_profiles WHERE user_id=?').get(appRow.user_id);
    const notes = db.prepare('SELECT id, author_name, author_role, note, created_at FROM application_notes WHERE application_id=? ORDER BY created_at DESC').all(appId);
    const feedbacks = db.prepare(`
      SELECT f.*, u.name AS interviewer_name
      FROM interview_feedback f
      JOIN interviews i ON i.id = f.interview_id
      JOIN users u ON u.id = f.interviewer_id
      WHERE i.application_id=?
      ORDER BY f.submitted_at DESC
    `).all(appId);

    result.candidateProfile = profile ? {
      headline: profile.headline,
      summary: profile.summary,
      skills: parseJson(profile.skills, []),
      education: parseJson(profile.education, []),
      experience: parseJson(profile.experience, []),
      portfolioLinks: parseJson(profile.portfolio_links, []),
    } : null;
    result.internalNotes = notes;
    result.interviewFeedbacks = feedbacks;
  }

  return ok(res, result);
});

// PATCH /applications/:id/status — Move application through permitted pipeline stages
router.patch('/applications/:id/status', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager', 'super_admin'), (req, res) => {
  const appId = parseId(req.params.id);
  const newStatus = sanitizeText(req.body.status, 40);
  const note = sanitizeText(req.body.note || '', 500);
  if (!appId) return fail(res, 400, 'Invalid application ID.');
  if (!VALID_STAGES.includes(newStatus) || newStatus === 'Withdrawn') {
    return fail(res, 400, 'Invalid pipeline status.');
  }

  const appRow = db.prepare(`
    SELECT a.*, j.company_id, j.title AS job_title, j.company
    FROM applications a JOIN jobs j ON j.id = a.job_id
    WHERE a.id=?
  `).get(appId);
  if (!appRow) return fail(res, 404, 'Application not found.');
  if (req.user.role !== 'super_admin' && appRow.company_id !== req.user.companyId) {
    return fail(res, 403, 'You cannot update applications from another company.');
  }

  // Hiring Manager allowed stages check
  if (req.user.role === 'hiring_manager' && !['Shortlisted', 'Interview', 'Assessment', 'Offered', 'Hired', 'Rejected'].includes(newStatus)) {
    return fail(res, 403, 'Hiring Manager cannot move to that stage.');
  }

  const previousStatus = appRow.status;
  if (previousStatus === newStatus) {
    return fail(res, 400, `Application is already in "${newStatus}" stage.`);
  }
  const allowedNext = ALLOWED_TRANSITIONS[previousStatus] || [];
  if (req.user.role !== 'super_admin' && !allowedNext.includes(newStatus)) {
    return fail(res, 400, `Cannot move application directly from "${previousStatus}" to "${newStatus}".`);
  }

  const now = Date.now();
  db.prepare('UPDATE applications SET status=?, updated_at=? WHERE id=?').run(newStatus, now, appId);
  db.prepare(`
    INSERT INTO application_events(application_id, actor_id, actor_name, actor_role, previous_status, new_status, note, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
  `).run(appId, req.user.id, req.user.name, req.user.role, previousStatus, newStatus, note || `Stage updated to ${newStatus}.`, now);

  notify({
    recipientId: appRow.user_id,
    actorId: req.user.id,
    type: 'application_status',
    title: `Application Update: ${appRow.job_title}`,
    message: `Your application at ${appRow.company} moved from ${previousStatus} to ${newStatus}.`,
    resourceType: 'application',
    resourceId: appId,
  });

  auditLog({
    actorId: req.user.id,
    actorEmail: req.user.email,
    companyId: appRow.company_id,
    action: 'application_stage_changed',
    entityType: 'application',
    entityId: appId,
    metadata: { previousStatus, newStatus },
  });

  return ok(res, { id: appId, previousStatus, status: newStatus }, `Application moved to ${newStatus}.`);
});

// POST /applications/:id/notes — Internal hiring note (never exposed to candidate!)
router.post('/applications/:id/notes', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager'), (req, res) => {
  const appId = parseId(req.params.id);
  const note = sanitizeText(req.body.note, 2000);
  if (!appId) return fail(res, 400, 'Invalid application ID.');
  if (!note) return fail(res, 400, 'Note content is required.');

  const appRow = db.prepare(`
    SELECT a.*, j.company_id FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id=?
  `).get(appId);
  if (!appRow) return fail(res, 404, 'Application not found.');
  if (appRow.company_id !== req.user.companyId) {
    return fail(res, 403, 'You can only add notes for your own company applications.');
  }

  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO application_notes(application_id, author_id, author_name, author_role, note, created_at)
    VALUES(?, ?, ?, ?, ?, ?)
  `).run(appId, req.user.id, req.user.name, req.user.role, note, now);

  return ok(res, {
    id: Number(info.lastInsertRowid),
    author_name: req.user.name,
    author_role: req.user.role,
    note,
    created_at: now,
  }, 'Internal note added.', 201);
});

// POST /applications/:id/withdraw — Candidate owner withdraws application if policy allows
router.post('/applications/:id/withdraw', auth(), requireRoles('candidate'), (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return fail(res, 400, 'Invalid application ID.');
  if (getSetting('allow_application_withdraw', 'true') !== 'true') {
    return fail(res, 403, 'Application withdrawal is disabled by platform policy.');
  }

  const appRow = db.prepare(`
    SELECT a.*, j.company_id, j.title AS job_title
    FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id=?
  `).get(appId);
  if (!appRow) return fail(res, 404, 'Application not found.');
  if (appRow.user_id !== req.user.id) return fail(res, 403, 'You can only withdraw your own application.');
  if (['Hired', 'Rejected', 'Withdrawn'].includes(appRow.status)) {
    return fail(res, 400, `Cannot withdraw an application that is already ${appRow.status}.`);
  }

  const previousStatus = appRow.status;
  const now = Date.now();
  const reason = sanitizeText(req.body.reason || 'Withdrawn by candidate.', 400);

  db.prepare("UPDATE applications SET status='Withdrawn', updated_at=? WHERE id=?").run(now, appId);
  db.prepare(`
    INSERT INTO application_events(application_id, actor_id, actor_name, actor_role, previous_status, new_status, note, created_at)
    VALUES(?, ?, ?, ?, ?, 'Withdrawn', ?, ?)
  `).run(appId, req.user.id, req.user.name, 'candidate', previousStatus, reason, now);

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: appRow.company_id, action: 'application_withdrawn', entityType: 'application', entityId: appId });
  return ok(res, { id: appId, status: 'Withdrawn' }, 'Application withdrawn.');
});

// GET /applications/:id/timeline — Permitted application event history
router.get('/applications/:id/timeline', auth(), (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return fail(res, 400, 'Invalid application ID.');
  const appRow = db.prepare(`
    SELECT a.*, j.company_id FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id=?
  `).get(appId);
  if (!appRow) return fail(res, 404, 'Application not found.');

  if (req.user.id !== appRow.user_id && !canCompanyAccessApp(req.user, appRow)) {
    return fail(res, 403, 'You do not have permission to view this timeline.');
  }

  const events = db.prepare(`
    SELECT id, actor_name, actor_role, previous_status, new_status, note, created_at
    FROM application_events WHERE application_id=? ORDER BY created_at ASC
  `).all(appId);
  return ok(res, events);
});

module.exports = router;

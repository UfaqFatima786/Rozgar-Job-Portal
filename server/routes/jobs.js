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
  matchJobAlertsForJob,
} = require('../utils/helpers');

const SORT_WHITELIST = {
  publishedAt: 'COALESCE(j.published_at, j.created_at)',
  new: 'COALESCE(j.published_at, j.created_at)',
  pay: 'COALESCE(j.salary_max, j.pay)',
  salaryMax: 'COALESCE(j.salary_max, j.pay)',
  salaryMin: 'COALESCE(j.salary_min, j.pay)',
  deadline: 'j.deadline',
  views: 'j.views_count',
};

function formatJob(row) {
  if (!row) return null;
  return {
    ...row,
    requirements: parseJson(row.requirements, []),
    skills: parseJson(row.skills, []),
    applied: !!row.applied,
    saved: !!row.saved,
  };
}

function getVerifiedCompanyForUser(user) {
  if (!user.companyId) return null;
  return db.prepare('SELECT * FROM companies WHERE id=?').get(user.companyId);
}

// GET /jobs/categories — Public categories & skills taxonomy
router.get('/categories', (req, res) => {
  const rows = db.prepare('SELECT id, name, skills FROM categories ORDER BY name ASC').all();
  return ok(res, rows.map((r) => ({ id: r.id, name: r.name, skills: parseJson(r.skills, []) })));
});

// GET /jobs/recommended — Explainable AI-style job recommendations for logged-in candidate (Bonus +4)
router.get('/recommended', auth(), requireRoles('candidate'), (req, res) => {
  const prof = db.prepare('SELECT * FROM candidate_profiles WHERE user_id=?').get(req.user.id);
  const skills = parseJson(prof?.skills, []).map((s) => s.toLowerCase());
  const prefs = parseJson(prof?.preferences, {});
  const dismissed = new Set(parseJson(prof?.dismissed_recommendations, []));
  const now = Date.now();

  const jobs = db.prepare(`
    SELECT j.*, c.verification_status, c.logo_url AS company_logo,
      EXISTS(SELECT 1 FROM applications a WHERE a.job_id=j.id AND a.user_id=@uid) AS applied,
      EXISTS(SELECT 1 FROM saved s WHERE s.job_id=j.id AND s.user_id=@uid) AS saved
    FROM jobs j
    LEFT JOIN companies c ON c.id = j.company_id
    WHERE j.status='published' AND (j.deadline=0 OR j.deadline>=@now)
      AND COALESCE(c.verification_status, 'verified')='verified'
    ORDER BY j.published_at DESC
  `).all({ uid: req.user.id, now });

  const scored = jobs
    .filter((j) => !dismissed.has(j.id) && !j.applied)
    .map((j) => {
      const jobSkills = parseJson(j.skills, []);
      const matchedSkills = jobSkills.filter((s) => skills.includes(s.toLowerCase()));
      const reasons = [];
      let score = 0;

      if (matchedSkills.length) {
        score += matchedSkills.length * 25;
        reasons.push(`Matches ${matchedSkills.length} skill${matchedSkills.length > 1 ? 's' : ''}: ${matchedSkills.join(', ')}`);
      }
      if (prefs.preferredLocation && j.location.toLowerCase().includes(prefs.preferredLocation.toLowerCase())) {
        score += 20;
        reasons.push(`Matches preferred city (${j.location})`);
      }
      if (prefs.workplaceMode && prefs.workplaceMode !== 'Any' && j.workplace_mode === prefs.workplaceMode) {
        score += 15;
        reasons.push(`Matches ${j.workplace_mode} work mode`);
      }
      if (prefs.preferredType && j.employment_type === prefs.preferredType) {
        score += 10;
        reasons.push(`Matches ${j.employment_type} preference`);
      }
      if (prefs.expectedSalary && (j.salary_max || j.pay) >= Number(prefs.expectedSalary)) {
        score += 10;
        reasons.push('Meets expected salary');
      }
      if (!reasons.length) {
        score = 5;
        reasons.push('Recently published from a verified employer');
      }
      return { ...formatJob(j), matchScore: Math.min(99, score), matchReasons: reasons };
    })
    .sort((a, b) => b.matchScore - a.matchScore)
    .slice(0, 6);

  return ok(res, scored);
});

// POST /jobs/:id/dismiss-recommendation
router.post('/:id/dismiss-recommendation', auth(), requireRoles('candidate'), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  db.prepare('INSERT OR IGNORE INTO candidate_profiles(user_id, updated_at) VALUES(?, ?)').run(req.user.id, Date.now());
  const prof = db.prepare('SELECT dismissed_recommendations FROM candidate_profiles WHERE user_id=?').get(req.user.id);
  const dismissed = new Set(parseJson(prof?.dismissed_recommendations, []));
  dismissed.add(jobId);
  db.prepare('UPDATE candidate_profiles SET dismissed_recommendations=? WHERE user_id=?')
    .run(JSON.stringify(Array.from(dismissed)), req.user.id);
  return ok(res, { dismissed: true }, 'Recommendation dismissed.');
});

// GET /jobs — Public search with filters, sorting, pagination (PDF 6.4 & 6.11)
router.get('/', auth(false), (req, res) => {
  const search = sanitizeText(req.query.search || req.query.q || '', 120).toLowerCase();
  const location = sanitizeText(req.query.location || req.query.loc || '', 80).toLowerCase();
  const category = sanitizeText(req.query.category || req.query.cat || '', 60);
  const employmentType = sanitizeText(req.query.employmentType || req.query.type || '', 40);
  const workplaceMode = sanitizeText(req.query.workplaceMode || '', 40);
  const experienceLevel = sanitizeText(req.query.experienceLevel || '', 40);
  const salaryMin = Number(req.query.salaryMin) || 0;
  const salaryMax = Number(req.query.salaryMax) || 0;
  const datePosted = sanitizeText(req.query.datePosted || '', 20);
  const companyId = parseId(req.query.companyId) || 0;
  const sortBy = SORT_WHITELIST[req.query.sortBy || req.query.sort] || SORT_WHITELIST.publishedAt;
  const order = String(req.query.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const includeAllCompany = req.query.scope === 'company' && req.user && req.user.companyId;
  const includeAllAdmin = req.query.scope === 'admin' && req.user && req.user.role === 'super_admin';

  let sinceTs = 0;
  if (datePosted === '24h') sinceTs = Date.now() - 864e5;
  else if (datePosted === '7d') sinceTs = Date.now() - 7 * 864e5;
  else if (datePosted === '30d') sinceTs = Date.now() - 30 * 864e5;

  let where = '1=1';
  if (includeAllAdmin) {
    // Super admin sees all
  } else if (includeAllCompany) {
    where = 'j.company_id = @userCompanyId';
  } else {
    where = "j.status='published' AND COALESCE(c.verification_status, 'verified')='verified'";
  }

  const params = {
    uid: req.user ? req.user.id : 0,
    cat: category,
    empType: employmentType,
    mode: workplaceMode,
    exp: experienceLevel,
    loc: location,
    cid: companyId,
    salMin: salaryMin,
    salMax: salaryMax,
    since: sinceTs,
    q: search,
  };
  if (includeAllCompany && !includeAllAdmin) {
    params.userCompanyId = req.user?.companyId || 0;
  }

  const rows = db.prepare(`
    SELECT j.*, c.verification_status, c.logo_url AS company_logo,
      EXISTS(SELECT 1 FROM applications a WHERE a.job_id=j.id AND a.user_id=@uid) AS applied,
      EXISTS(SELECT 1 FROM saved s WHERE s.job_id=j.id AND s.user_id=@uid) AS saved,
      (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicants_count
    FROM jobs j
    LEFT JOIN companies c ON c.id = j.company_id
    WHERE ${where}
      AND (@cat='' OR j.category=@cat)
      AND (@empType='' OR j.employment_type=@empType OR j.type=@empType)
      AND (@mode='' OR j.workplace_mode=@mode)
      AND (@exp='' OR j.experience_level=@exp)
      AND (@loc='' OR lower(j.location) LIKE '%'||@loc||'%')
      AND (@cid=0 OR j.company_id=@cid)
      AND (@salMin=0 OR COALESCE(j.salary_max, j.pay)>=@salMin)
      AND (@salMax=0 OR COALESCE(j.salary_min, j.pay)<=@salMax)
      AND (@since=0 OR COALESCE(j.published_at, j.created_at)>=@since)
      AND (@q='' OR lower(j.title||' '||j.company||' '||j.description||' '||j.skills) LIKE '%'||@q||'%')
    ORDER BY ${sortBy} ${order}
  `).all(params);

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const items = rows.slice((page - 1) * limit, page * limit).map(formatJob);

  return ok(res, { items, total, page, limit, totalPages });
});

// GET /jobs/:id — Job details + safe view count increment
router.get('/:id', auth(false), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');

  const job = db.prepare(`
    SELECT j.*, c.verification_status, c.logo_url AS company_logo, c.industry AS company_industry,
           c.website AS company_website, c.location AS company_location, c.description AS company_description,
      EXISTS(SELECT 1 FROM applications a WHERE a.job_id=j.id AND a.user_id=@uid) AS applied,
      EXISTS(SELECT 1 FROM saved s WHERE s.job_id=j.id AND s.user_id=@uid) AS saved
    FROM jobs j
    LEFT JOIN companies c ON c.id = j.company_id
    WHERE j.id=@id
  `).get({ id: jobId, uid: req.user ? req.user.id : 0 });

  if (!job) return fail(res, 404, 'Job not found.');

  const isCompanyStaff = req.user && req.user.companyId === job.company_id;
  const isSuper = req.user && req.user.role === 'super_admin';
  if (job.status !== 'published' && !isCompanyStaff && !isSuper) {
    return fail(res, 404, 'Job is not publicly available.');
  }

  db.prepare('UPDATE jobs SET views_count = views_count + 1 WHERE id=?').run(jobId);
  job.views_count = (job.views_count || 0) + 1;

  return ok(res, formatJob(job));
});

// POST /jobs — Create job (draft or published) by verified Company Admin / Recruiter
router.post('/', auth(), requireRoles('company_admin', 'recruiter'), (req, res) => {
  const company = getVerifiedCompanyForUser(req.user);
  if (!company) return fail(res, 403, 'You must belong to a company to create jobs.');
  if (company.verification_status !== 'verified') {
    return fail(res, 403, 'Your company must be verified by Platform Super Admin before posting jobs.');
  }

  const title = sanitizeText(req.body.title, 150);
  const location = sanitizeText(req.body.location, 100);
  const category = sanitizeText(req.body.category || 'Technology', 60);
  const employmentType = sanitizeText(req.body.employmentType || req.body.type || 'Full-time', 40);
  const workplaceMode = ['On-site', 'Hybrid', 'Remote'].includes(req.body.workplaceMode)
    ? req.body.workplaceMode
    : (employmentType === 'Remote' ? 'Remote' : 'On-site');
  const experienceLevel = ['Entry', 'Junior', 'Mid', 'Senior', 'Lead'].includes(req.body.experienceLevel)
    ? req.body.experienceLevel
    : 'Mid';
  const salaryMin = Number(req.body.salaryMin ?? req.body.pay ?? 0);
  const salaryMax = Number(req.body.salaryMax ?? req.body.pay ?? salaryMin);
  const description = sanitizeText(req.body.description, 5000);
  const requirements = Array.isArray(req.body.requirements)
    ? req.body.requirements.map((r) => sanitizeText(r, 300)).filter(Boolean)
    : String(req.body.requirements || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const skills = Array.isArray(req.body.skills)
    ? req.body.skills.map((s) => sanitizeText(s, 50)).filter(Boolean)
    : String(req.body.skills || '').split(',').map((s) => s.trim()).filter(Boolean);
  const deadline = req.body.deadline ? Number(new Date(req.body.deadline).getTime()) : Date.now() + 30 * 864e5;
  const assignedHmId = parseId(req.body.assignedHiringManagerId) || null;

  if (!title || !location || !description) {
    return fail(res, 400, 'Title, location, and description are required.');
  }
  if (Number.isNaN(salaryMin) || Number.isNaN(salaryMax) || salaryMin < 0 || salaryMax < 0) {
    return fail(res, 400, 'Salary values must be valid non-negative numbers.');
  }
  if (salaryMin > salaryMax) {
    return fail(res, 400, 'Minimum salary cannot exceed maximum salary.');
  }
  if (!deadline || Number.isNaN(deadline) || deadline < Date.now() - 864e5) {
    return fail(res, 400, 'Provide a valid future application deadline.');
  }

  const wantsPublish = req.body.publish === true || req.body.status === 'published';
  const needsModeration = getSetting('require_job_moderation', 'false') === 'true';
  const status = wantsPublish ? (needsModeration ? 'pending_approval' : 'published') : 'draft';
  const now = Date.now();
  const publishedAt = status === 'published' ? now : 0;

  const info = db.prepare(`
    INSERT INTO jobs(
      company_id, company, created_by, assigned_hiring_manager_id, title, description,
      requirements, skills, category, type, employment_type, workplace_mode, location,
      pay, salary_min, salary_max, experience_level, status, deadline, published_at, employer_id, created_at
    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    company.id,
    company.name,
    req.user.id,
    assignedHmId,
    title,
    description,
    JSON.stringify(requirements),
    JSON.stringify(skills),
    category,
    employmentType,
    employmentType,
    workplaceMode,
    location,
    salaryMax,
    salaryMin,
    salaryMax,
    experienceLevel,
    status,
    deadline,
    publishedAt,
    req.user.id,
    now
  );

  const created = db.prepare('SELECT * FROM jobs WHERE id=?').get(info.lastInsertRowid);
  if (status === 'published') matchJobAlertsForJob(created);

  auditLog({
    actorId: req.user.id,
    actorEmail: req.user.email,
    companyId: company.id,
    action: `job_created_${status}`,
    entityType: 'job',
    entityId: created.id,
  });

  return ok(res, formatJob(created), status === 'published' ? 'Job published.' : status === 'pending_approval' ? 'Job submitted for moderation approval.' : 'Job saved as draft.', 201);
});

// PUT /jobs/:id — Edit job within own company
router.put('/:id', auth(), requireRoles('company_admin', 'recruiter'), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (job.company_id !== req.user.companyId) {
    return fail(res, 403, 'You can only edit jobs belonging to your company.');
  }

  const title = req.body.title !== undefined ? sanitizeText(req.body.title, 150) : job.title;
  const location = req.body.location !== undefined ? sanitizeText(req.body.location, 100) : job.location;
  const category = req.body.category !== undefined ? sanitizeText(req.body.category, 60) : job.category;
  const employmentType = req.body.employmentType !== undefined ? sanitizeText(req.body.employmentType, 40) : job.employment_type;
  const workplaceMode = ['On-site', 'Hybrid', 'Remote'].includes(req.body.workplaceMode) ? req.body.workplaceMode : job.workplace_mode;
  const experienceLevel = ['Entry', 'Junior', 'Mid', 'Senior', 'Lead'].includes(req.body.experienceLevel) ? req.body.experienceLevel : job.experience_level;
  const salaryMin = req.body.salaryMin !== undefined ? Number(req.body.salaryMin) : job.salary_min;
  const salaryMax = req.body.salaryMax !== undefined ? Number(req.body.salaryMax) : job.salary_max;
  const description = req.body.description !== undefined ? sanitizeText(req.body.description, 5000) : job.description;
  const requirements = req.body.requirements !== undefined
    ? JSON.stringify(Array.isArray(req.body.requirements) ? req.body.requirements : String(req.body.requirements).split('\n').map((s) => s.trim()).filter(Boolean))
    : job.requirements;
  const skills = req.body.skills !== undefined
    ? JSON.stringify(Array.isArray(req.body.skills) ? req.body.skills : String(req.body.skills).split(',').map((s) => s.trim()).filter(Boolean))
    : job.skills;
  const deadline = req.body.deadline !== undefined ? Number(new Date(req.body.deadline).getTime()) : job.deadline;

  if (!title || !location || !description) return fail(res, 400, 'Title, location, and description cannot be empty.');
  if (salaryMin < 0 || salaryMax < 0 || salaryMin > salaryMax) {
    return fail(res, 400, 'Invalid salary range: min must not exceed max.');
  }

  db.prepare(`
    UPDATE jobs SET title=?, location=?, category=?, type=?, employment_type=?, workplace_mode=?,
      experience_level=?, salary_min=?, salary_max=?, pay=?, description=?, requirements=?, skills=?, deadline=?
    WHERE id=?
  `).run(title, location, category, employmentType, employmentType, workplaceMode, experienceLevel, salaryMin, salaryMax, salaryMax, description, requirements, skills, deadline, jobId);

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: req.user.companyId, action: 'job_updated', entityType: 'job', entityId: jobId });
  return ok(res, formatJob(db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId)), 'Job updated.');
});

// PATCH /jobs/:id/publish — Publish draft/paused job subject to verification & moderation policy
router.patch('/:id/publish', auth(), requireRoles('company_admin', 'recruiter'), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (job.company_id !== req.user.companyId) return fail(res, 403, 'Access denied for this company job.');

  const company = getVerifiedCompanyForUser(req.user);
  if (!company || company.verification_status !== 'verified') {
    return fail(res, 403, 'Verified company status is required to publish jobs.');
  }

  const needsModeration = getSetting('require_job_moderation', 'false') === 'true';
  const nextStatus = needsModeration ? 'pending_approval' : 'published';
  const publishedAt = nextStatus === 'published' ? (job.published_at || Date.now()) : job.published_at;

  db.prepare('UPDATE jobs SET status=?, published_at=? WHERE id=?').run(nextStatus, publishedAt, jobId);
  const updated = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (nextStatus === 'published') matchJobAlertsForJob(updated);

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: req.user.companyId, action: `job_${nextStatus}`, entityType: 'job', entityId: jobId });
  return ok(res, formatJob(updated), nextStatus === 'published' ? 'Job published.' : 'Job submitted for moderation approval.');
});

// PATCH /jobs/:id/status — Pause, close, or archive own company job
router.patch('/:id/status', auth(), requireRoles('company_admin', 'recruiter'), (req, res) => {
  const jobId = parseId(req.params.id);
  const nextStatus = String(req.body.status || '').trim();
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  if (!['draft', 'paused', 'closed', 'archived', 'published'].includes(nextStatus)) {
    return fail(res, 400, 'Invalid job status.');
  }
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (job.company_id !== req.user.companyId) return fail(res, 403, 'Access denied.');

  if (nextStatus === 'published') {
    const company = getVerifiedCompanyForUser(req.user);
    if (!company || company.verification_status !== 'verified') {
      return fail(res, 403, 'Company must be verified to publish.');
    }
  }

  db.prepare('UPDATE jobs SET status=?, published_at=CASE WHEN ?=\'published\' AND published_at=0 THEN ? ELSE published_at END WHERE id=?')
    .run(nextStatus, nextStatus, Date.now(), jobId);
  const updated = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (nextStatus === 'published') matchJobAlertsForJob(updated);

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: req.user.companyId, action: `job_status_${nextStatus}`, entityType: 'job', entityId: jobId });
  return ok(res, formatJob(updated), `Job status changed to ${nextStatus}.`);
});

// DELETE /jobs/:id — Archive job (preserves applications and audit history)
router.delete('/:id', auth(), requireRoles('company_admin', 'recruiter', 'super_admin'), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (req.user.role !== 'super_admin' && job.company_id !== req.user.companyId) {
    return fail(res, 403, 'You can only archive your own company jobs.');
  }

  db.prepare("UPDATE jobs SET status='archived' WHERE id=?").run(jobId);
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: job.company_id || 0, action: 'job_archived', entityType: 'job', entityId: jobId });
  return ok(res, { id: jobId, status: 'archived' }, 'Job archived.');
});

// POST /jobs/:id/report — Authenticated user reports suspicious job
router.post('/:id/report', auth(), (req, res) => {
  const jobId = parseId(req.params.id);
  const reason = sanitizeText(req.body.reason, 120);
  const details = sanitizeText(req.body.details || '', 1000);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  if (!reason) return fail(res, 400, 'Please specify a reason for reporting.');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');

  const info = db.prepare(`
    INSERT INTO job_reports(job_id, reporter_id, reason, details, status, created_at)
    VALUES(?, ?, ?, ?, 'open', ?)
  `).run(jobId, req.user.id, reason, details, Date.now());

  const superAdmins = db.prepare("SELECT id FROM users WHERE role='super_admin' OR id IN (SELECT user_id FROM admins)").all();
  for (const sa of superAdmins) {
    notify({
      recipientId: sa.id,
      actorId: req.user.id,
      type: 'job_reported',
      title: 'Job Listing Reported',
      message: `"${job.title}" at ${job.company} was reported for: ${reason}`,
      resourceType: 'job',
      resourceId: jobId,
    });
  }

  return ok(res, { id: Number(info.lastInsertRowid), status: 'open' }, 'Report submitted for moderation review.', 201);
});

// POST & DELETE /jobs/:id/save — Bookmark a job (Candidate)
router.post('/:id/save', auth(), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  const job = db.prepare('SELECT id FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');

  const had = db.prepare('DELETE FROM saved WHERE user_id=? AND job_id=?').run(req.user.id, jobId).changes;
  if (!had) {
    db.prepare('INSERT OR IGNORE INTO saved(user_id, job_id, created_at) VALUES(?, ?, ?)').run(req.user.id, jobId, Date.now());
  }
  return ok(res, { saved: !had }, !had ? 'Job saved.' : 'Removed from saved jobs.');
});

router.delete('/:id/save', auth(), (req, res) => {
  const jobId = parseId(req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  db.prepare('DELETE FROM saved WHERE user_id=? AND job_id=?').run(req.user.id, jobId);
  return ok(res, { saved: false }, 'Removed from saved jobs.');
});

// POST /jobs/:jobId/applications (and legacy /:id/apply) — Candidate applies with resume & cover letter
function handleApply(req, res) {
  const jobId = parseId(req.params.jobId || req.params.id);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');

  const requireEmailVerif = getSetting('require_email_verification', 'false') === 'true';
  if (requireEmailVerif && !req.user.emailVerified) {
    return fail(res, 403, 'Please verify your email address before applying to jobs.');
  }

  const job = db.prepare(`
    SELECT j.*, c.verification_status
    FROM jobs j LEFT JOIN companies c ON c.id = j.company_id
    WHERE j.id=?
  `).get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (job.status !== 'published') return fail(res, 400, 'This job is not accepting applications right now.');
  if (job.deadline && job.deadline < Date.now()) return fail(res, 400, 'The application deadline for this job has passed.');

  const name = sanitizeText(req.body.name || req.user.name, 100);
  const email = sanitizeText(req.body.email || req.user.email, 150);
  const coverLetter = sanitizeText(req.body.coverLetter || req.body.note || '', 4000);
  const source = sanitizeText(req.body.source || 'Direct Portal', 60);
  const answers = Array.isArray(req.body.answers) ? req.body.answers : [];
  let resumeId = parseId(req.body.resumeId);
  let resumeUrl = '';
  let resumeName = '';

  if (!name || !email || !coverLetter) {
    return fail(res, 400, 'Name, email, and cover letter / pitch are required to apply.');
  }

  if (resumeId) {
    const resume = db.prepare('SELECT * FROM resumes WHERE id=? AND candidate_id=?').get(resumeId, req.user.id);
    if (!resume) return fail(res, 403, 'Selected resume does not belong to your account.');
    resumeUrl = resume.url;
    resumeName = resume.file_name;
  } else {
    const defResume = db.prepare('SELECT * FROM resumes WHERE candidate_id=? ORDER BY is_default DESC, uploaded_at DESC LIMIT 1').get(req.user.id);
    if (defResume) {
      resumeId = defResume.id;
      resumeUrl = defResume.url;
      resumeName = defResume.file_name;
    }
  }

  const existing = db.prepare('SELECT id, status FROM applications WHERE job_id=? AND user_id=?').get(jobId, req.user.id);
  if (existing && existing.status !== 'Withdrawn') {
    return fail(res, 409, 'You have already applied to this job.');
  }

  const now = Date.now();
  let appId;
  if (existing && existing.status === 'Withdrawn') {
    db.prepare(`
      UPDATE applications
      SET name=?, email=?, note=?, resume_id=?, resume_url=?, resume_name=?, cover_letter=?, answers=?, status='Applied', source=?, updated_at=?
      WHERE id=?
    `).run(name, email, coverLetter, resumeId, resumeUrl, resumeName, coverLetter, JSON.stringify(answers), source, now, existing.id);
    appId = existing.id;
    db.prepare(`
      INSERT INTO application_events(application_id, actor_id, actor_name, actor_role, previous_status, new_status, note, created_at)
      VALUES(?, ?, ?, ?, 'Withdrawn', 'Applied', 'Candidate re-submitted application.', ?)
    `).run(appId, req.user.id, req.user.name, req.user.role, now);
  } else {
    const info = db.prepare(`
      INSERT INTO applications(job_id, user_id, name, email, note, resume_id, resume_url, resume_name, cover_letter, answers, status, source, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Applied', ?, ?, ?)
    `).run(jobId, req.user.id, name, email, coverLetter, resumeId, resumeUrl, resumeName, coverLetter, JSON.stringify(answers), source, now, now);
    appId = Number(info.lastInsertRowid);
    db.prepare(`
      INSERT INTO application_events(application_id, actor_id, actor_name, actor_role, previous_status, new_status, note, created_at)
      VALUES(?, ?, ?, ?, '', 'Applied', 'Application submitted.', ?)
    `).run(appId, req.user.id, req.user.name, req.user.role, now);
  }

  // Notify company recruiters / company admins / job creator
  const staff = db.prepare(`
    SELECT user_id FROM company_members
    WHERE company_id=? AND membership_status='active' AND role IN ('company_admin','recruiter')
  `).all(job.company_id || 0);
  const notifiedIds = new Set(staff.map((s) => s.user_id));
  if (job.created_by) notifiedIds.add(job.created_by);
  for (const uid of notifiedIds) {
    notify({
      recipientId: uid,
      actorId: req.user.id,
      type: 'new_application',
      title: 'New Application Received',
      message: `${name} applied for ${job.title}.`,
      resourceType: 'application',
      resourceId: appId,
    });
  }

  auditLog({
    actorId: req.user.id,
    actorEmail: req.user.email,
    companyId: job.company_id || 0,
    action: 'application_submitted',
    entityType: 'application',
    entityId: appId,
    metadata: { jobId },
  });

  return ok(res, { id: appId, jobId, status: 'Applied' }, 'Application submitted successfully.', 201);
}

router.post('/:jobId/applications', auth(), requireRoles('candidate'), handleApply);
router.post('/:id/apply', auth(), requireRoles('candidate'), handleApply);

module.exports = router;

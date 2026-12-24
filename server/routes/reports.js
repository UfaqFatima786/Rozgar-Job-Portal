const router = require('express').Router();
const db = require('../db');
const { auth, requireRoles } = require('../middleware/auth');
const { ok, fail, parseId } = require('../utils/helpers');

// GET /dashboard/candidate
router.get('/dashboard/candidate', auth(), requireRoles('candidate'), (req, res) => {
  const applications = db.prepare(`
    SELECT a.id, a.job_id, a.status, a.created_at, a.updated_at, a.resume_name,
           j.title, j.company, j.location, j.employment_type, j.workplace_mode
    FROM applications a JOIN jobs j ON j.id = a.job_id
    WHERE a.user_id=? ORDER BY a.updated_at DESC, a.created_at DESC
  `).all(req.user.id);

  const savedCount = db.prepare('SELECT COUNT(*) c FROM saved WHERE user_id=?').get(req.user.id).c;
  const alertsCount = db.prepare('SELECT COUNT(*) c FROM job_alerts WHERE candidate_id=? AND is_active=1').get(req.user.id).c;
  const upcomingInterviews = db.prepare(`
    SELECT i.*, j.title AS job_title, j.company AS company_name
    FROM interviews i JOIN jobs j ON j.id = i.job_id
    WHERE i.candidate_id=? AND i.status!='Cancelled' AND i.scheduled_at >= ?
    ORDER BY i.scheduled_at ASC
  `).all(req.user.id, Date.now() - 3600000);

  return ok(res, {
    totals: {
      applications: applications.length,
      savedJobs: savedCount,
      activeAlerts: alertsCount,
      upcomingInterviews: upcomingInterviews.length,
    },
    applications,
    upcomingInterviews,
  });
});

// GET /dashboard/company
router.get('/dashboard/company', auth(), requireRoles('company_admin'), (req, res) => {
  if (!req.user.companyId) return fail(res, 400, 'No company assigned.');
  const cid = req.user.companyId;
  const company = db.prepare('SELECT * FROM companies WHERE id=?').get(cid);
  const totals = {
    jobs: db.prepare('SELECT COUNT(*) c FROM jobs WHERE company_id=?').get(cid).c,
    openJobs: db.prepare("SELECT COUNT(*) c FROM jobs WHERE company_id=? AND status='published'").get(cid).c,
    applications: db.prepare('SELECT COUNT(*) c FROM applications a JOIN jobs j ON j.id=a.job_id WHERE j.company_id=?').get(cid).c,
    hired: db.prepare("SELECT COUNT(*) c FROM applications a JOIN jobs j ON j.id=a.job_id WHERE j.company_id=? AND a.status='Hired'").get(cid).c,
    interviews: db.prepare("SELECT COUNT(*) c FROM interviews WHERE company_id=? AND status!='Cancelled'").get(cid).c,
    staff: db.prepare("SELECT COUNT(*) c FROM company_members WHERE company_id=? AND membership_status='active'").get(cid).c,
  };
  const pipelineByStage = db.prepare(`
    SELECT a.status AS label, COUNT(*) AS count
    FROM applications a JOIN jobs j ON j.id = a.job_id
    WHERE j.company_id=? GROUP BY a.status ORDER BY count DESC
  `).all(cid);
  const jobs = db.prepare(`
    SELECT j.*, (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicants_count
    FROM jobs j WHERE j.company_id=? ORDER BY j.created_at DESC
  `).all(cid);

  return ok(res, { company, totals, pipelineByStage, jobs });
});

// GET /dashboard/recruiter
router.get('/dashboard/recruiter', auth(), requireRoles('recruiter', 'company_admin'), (req, res) => {
  if (!req.user.companyId) return fail(res, 400, 'No company assigned.');
  const cid = req.user.companyId;
  const jobs = db.prepare(`
    SELECT j.*, (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicants_count
    FROM jobs j WHERE j.company_id=? ORDER BY j.created_at DESC
  `).all(cid);
  const pendingReviews = db.prepare(`
    SELECT a.id, a.name, a.email, a.status, a.created_at, j.title AS job_title, j.id AS job_id
    FROM applications a JOIN jobs j ON j.id = a.job_id
    WHERE j.company_id=? AND a.status IN ('Applied','Under Review','Shortlisted','Assessment')
    ORDER BY a.created_at DESC LIMIT 30
  `).all(cid);
  const interviews = db.prepare(`
    SELECT i.*, j.title AS job_title, u.name AS candidate_name
    FROM interviews i JOIN jobs j ON j.id = i.job_id JOIN users u ON u.id = i.candidate_id
    WHERE i.company_id=? AND i.status!='Cancelled' ORDER BY i.scheduled_at ASC
  `).all(cid);

  return ok(res, {
    totals: {
      jobs: jobs.length,
      pendingReviews: pendingReviews.length,
      upcomingInterviews: interviews.length,
    },
    jobs,
    pendingReviews,
    interviews,
  });
});

// GET /dashboard/hiring-manager
router.get('/dashboard/hiring-manager', auth(), requireRoles('hiring_manager', 'company_admin'), (req, res) => {
  if (!req.user.companyId) return fail(res, 400, 'No company assigned.');
  const cid = req.user.companyId;
  const vacancies = db.prepare(`
    SELECT j.*, (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS applicants_count
    FROM jobs j WHERE j.company_id=? AND (j.assigned_hiring_manager_id=? OR j.assigned_hiring_manager_id IS NULL)
    ORDER BY j.created_at DESC
  `).all(cid, req.user.id);

  const decisionQueue = db.prepare(`
    SELECT a.id, a.name, a.email, a.status, a.updated_at, j.title AS job_title, j.id AS job_id,
           (SELECT ROUND(AVG(f.rating), 1) FROM interview_feedback f JOIN interviews i ON i.id=f.interview_id WHERE i.application_id=a.id) AS avg_rating,
           (SELECT GROUP_CONCAT(f.recommendation, ', ') FROM interview_feedback f JOIN interviews i ON i.id=f.interview_id WHERE i.application_id=a.id) AS recommendations
    FROM applications a JOIN jobs j ON j.id = a.job_id
    WHERE j.company_id=? AND a.status IN ('Shortlisted','Interview','Assessment','Offered')
    ORDER BY a.updated_at DESC
  `).all(cid);

  return ok(res, {
    totals: {
      vacancies: vacancies.length,
      decisionQueue: decisionQueue.length,
      offered: decisionQueue.filter((d) => d.status === 'Offered').length,
    },
    vacancies,
    decisionQueue,
  });
});

// GET /dashboard/interviewer
router.get('/dashboard/interviewer', auth(), requireRoles('interviewer'), (req, res) => {
  const interviews = db.prepare(`
    SELECT i.*, j.title AS job_title, j.company AS company_name, u.name AS candidate_name, u.email AS candidate_email,
           EXISTS(SELECT 1 FROM interview_feedback f WHERE f.interview_id=i.id AND f.interviewer_id=?) AS feedback_submitted
    FROM interviews i
    JOIN interview_panel ip ON ip.interview_id = i.id
    JOIN jobs j ON j.id = i.job_id
    JOIN users u ON u.id = i.candidate_id
    WHERE ip.interviewer_id=?
    ORDER BY i.scheduled_at ASC
  `).all(req.user.id, req.user.id);

  const submittedFeedback = db.prepare(`
    SELECT f.*, j.title AS job_title, u.name AS candidate_name
    FROM interview_feedback f
    JOIN interviews i ON i.id = f.interview_id
    JOIN jobs j ON j.id = i.job_id
    JOIN users u ON u.id = i.candidate_id
    WHERE f.interviewer_id=?
    ORDER BY f.submitted_at DESC
  `).all(req.user.id);

  return ok(res, {
    totals: {
      assigned: interviews.length,
      pendingFeedback: interviews.filter((i) => !i.feedback_submitted && i.status !== 'Cancelled').length,
      submitted: submittedFeedback.length,
    },
    interviews,
    submittedFeedback,
  });
});

// GET /dashboard/platform — Platform Super Admin metrics
router.get('/dashboard/platform', auth(), requireRoles('super_admin'), (req, res) => {
  const now = Date.now();
  const sevenDaysAgo = now - 7 * 864e5;
  const totals = {
    users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
    companies: db.prepare('SELECT COUNT(*) c FROM companies').get().c,
    pendingCompanies: db.prepare("SELECT COUNT(*) c FROM companies WHERE verification_status='pending'").get().c,
    jobs: db.prepare('SELECT COUNT(*) c FROM jobs').get().c,
    publishedJobs: db.prepare("SELECT COUNT(*) c FROM jobs WHERE status='published'").get().c,
    applications: db.prepare('SELECT COUNT(*) c FROM applications').get().c,
    openReports: db.prepare("SELECT COUNT(*) c FROM job_reports WHERE status='open'").get().c,
    applicationsLast7Days: db.prepare('SELECT COUNT(*) c FROM applications WHERE created_at>=?').get(sevenDaysAgo).c,
  };

  const applicationCounts = db.prepare(`
    SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS count
    FROM applications WHERE created_at>=? GROUP BY day
  `).all(sevenDaysAgo);
  const appMap = new Map(applicationCounts.map((r) => [r.day, r.count]));
  const applicationsByDay = Array.from({ length: 7 }, (_, idx) => {
    const day = new Date(now - (6 - idx) * 864e5).toISOString().slice(0, 10);
    return { day, count: appMap.get(day) || 0 };
  });

  const jobsByCategory = db.prepare('SELECT category AS label, COUNT(*) AS count FROM jobs GROUP BY category ORDER BY count DESC').all();
  const jobsByType = db.prepare('SELECT employment_type AS label, COUNT(*) AS count FROM jobs GROUP BY employment_type ORDER BY count DESC').all();
  const usersByRole = db.prepare('SELECT role AS label, COUNT(*) AS count FROM users GROUP BY role ORDER BY count DESC').all();

  return ok(res, { totals, applicationsByDay, jobsByCategory, jobsByType, usersByRole });
});

// GET /reports/jobs/:jobId
router.get('/reports/jobs/:jobId', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager', 'super_admin'), (req, res) => {
  const jobId = parseId(req.params.jobId);
  if (!jobId) return fail(res, 400, 'Invalid job ID.');
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!job) return fail(res, 404, 'Job not found.');
  if (req.user.role !== 'super_admin' && job.company_id !== req.user.companyId) {
    return fail(res, 403, 'Access denied for this company job.');
  }
  const byStage = db.prepare('SELECT status AS stage, COUNT(*) AS count FROM applications WHERE job_id=? GROUP BY status').all(jobId);
  const totalApps = byStage.reduce((s, x) => s + x.count, 0);
  const hiredCount = (byStage.find((s) => s.stage === 'Hired') || { count: 0 }).count;
  return ok(res, {
    jobId,
    title: job.title,
    views: job.views_count,
    totalApplications: totalApps,
    conversionRate: job.views_count ? Number(((totalApps / job.views_count) * 100).toFixed(1)) : 0,
    hireRate: totalApps ? Number(((hiredCount / totalApps) * 100).toFixed(1)) : 0,
    byStage,
  });
});

// GET /reports/hiring — Company-scoped hiring funnel, time-to-hire, recruiter workload
router.get('/reports/hiring', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager', 'super_admin'), (req, res) => {
  const isSuper = req.user.role === 'super_admin';
  const cid = isSuper ? (parseId(req.query.companyId) || 0) : req.user.companyId;
  if (!isSuper && !cid) return fail(res, 400, 'No company scope.');

  const where = cid ? 'WHERE j.company_id=@cid' : '';
  const p = cid ? { cid } : {};
  const funnel = db.prepare(`
    SELECT a.status AS stage, COUNT(*) AS count
    FROM applications a JOIN jobs j ON j.id = a.job_id
    ${where}
    GROUP BY a.status
  `).all(p);

  const hiredDurations = db.prepare(`
    SELECT (a.updated_at - a.created_at) AS ms
    FROM applications a JOIN jobs j ON j.id = a.job_id
    ${cid ? 'WHERE j.company_id=@cid AND' : 'WHERE'} a.status='Hired' AND a.updated_at >= a.created_at
  `).all(p);

  const avgTimeToHireDays = hiredDurations.length
    ? Number((hiredDurations.reduce((s, r) => s + r.ms, 0) / hiredDurations.length / 864e5).toFixed(1))
    : 0;

  const workload = db.prepare(`
    SELECT u.name AS recruiter, COUNT(j.id) AS jobs_managed,
           SUM((SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id)) AS total_applicants
    FROM jobs j LEFT JOIN users u ON u.id = j.created_by
    ${where}
    GROUP BY j.created_by
  `).all(p);

  const sourcePerformance = db.prepare(`
    SELECT a.source, COUNT(*) AS count
    FROM applications a JOIN jobs j ON j.id = a.job_id
    ${where}
    GROUP BY a.source ORDER BY count DESC
  `).all(p);

  return ok(res, { funnel, avgTimeToHireDays, workload, sourcePerformance });
});

// GET /reports/export — CSV export of permitted company/platform hiring report (Bonus +2)
router.get('/reports/export', auth(), requireRoles('company_admin', 'super_admin'), (req, res) => {
  const isSuper = req.user.role === 'super_admin';
  const cid = isSuper ? (parseId(req.query.companyId) || 0) : req.user.companyId;
  const rows = db.prepare(`
    SELECT j.id AS job_id, j.title, j.company, j.location, j.category, j.employment_type, j.workplace_mode,
           j.status AS job_status, j.views_count,
           (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id) AS total_applications,
           (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id AND a.status='Shortlisted') AS shortlisted,
           (SELECT COUNT(*) FROM applications a WHERE a.job_id=j.id AND a.status='Hired') AS hired
    FROM jobs j
    ${cid ? 'WHERE j.company_id=@cid' : ''}
    ORDER BY j.created_at DESC
  `).all(cid ? { cid } : {});

  const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const headers = ['Job ID', 'Title', 'Company', 'Location', 'Category', 'Type', 'Mode', 'Status', 'Views', 'Applications', 'Shortlisted', 'Hired'];
  const csv = [
    headers.join(','),
    ...rows.map((r) => [
      r.job_id, r.title, r.company, r.location, r.category, r.employment_type, r.workplace_mode,
      r.job_status, r.views_count, r.total_applications, r.shortlisted, r.hired,
    ].map(escCsv).join(',')),
  ].join('\n');

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="rozgaar-hiring-report.csv"');
  return res.send(csv);
});

module.exports = router;

const router = require('express').Router();
const db = require('../db');
const { auth, requireRoles } = require('../middleware/auth');
const {
  ok,
  fail,
  parseId,
  sanitizeText,
  auditLog,
  notify,
} = require('../utils/helpers');

function getInterviewWithPanel(interviewId) {
  const iv = db.prepare(`
    SELECT i.*, j.title AS job_title, j.company AS company_name,
           u.name AS candidate_name, u.email AS candidate_email
    FROM interviews i
    JOIN jobs j ON j.id = i.job_id
    JOIN users u ON u.id = i.candidate_id
    WHERE i.id=?
  `).get(interviewId);
  if (!iv) return null;
  const panel = db.prepare(`
    SELECT u.id, u.name, u.email, cm.role
    FROM interview_panel ip
    JOIN users u ON u.id = ip.interviewer_id
    LEFT JOIN company_members cm ON cm.user_id = u.id AND cm.company_id = ?
    WHERE ip.interview_id=?
  `).all(iv.company_id, iv.id);
  return { ...iv, panelMembers: panel };
}

function canViewInterview(user, iv) {
  if (!user || !iv) return false;
  if (user.role === 'super_admin') return true;
  if (user.id === iv.candidate_id) return true;
  if (['company_admin', 'recruiter', 'hiring_manager'].includes(user.role) && user.companyId === iv.company_id) return true;
  if (user.role === 'interviewer') {
    return !!db.prepare('SELECT 1 FROM interview_panel WHERE interview_id=? AND interviewer_id=?').get(iv.id, user.id);
  }
  return false;
}

// POST /applications/:id/interviews — Schedule interview and assign panel
router.post('/applications/:id/interviews', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager'), (req, res) => {
  const appId = parseId(req.params.id);
  if (!appId) return fail(res, 400, 'Invalid application ID.');

  const appRow = db.prepare(`
    SELECT a.*, j.company_id, j.title AS job_title, j.company
    FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id=?
  `).get(appId);
  if (!appRow) return fail(res, 404, 'Application not found.');
  if (appRow.company_id !== req.user.companyId) {
    return fail(res, 403, 'You can only schedule interviews for your own company applications.');
  }

  const scheduledAt = req.body.scheduledAt ? new Date(req.body.scheduledAt).getTime() : 0;
  const durationMinutes = Math.min(240, Math.max(15, Number(req.body.durationMinutes) || 45));
  const timezone = sanitizeText(req.body.timezone || 'Asia/Karachi', 60);
  const type = ['Video', 'Phone', 'In-person', 'Technical'].includes(req.body.type) ? req.body.type : 'Video';
  const meetingUrl = sanitizeText(req.body.meetingUrl || '', 400);
  const location = sanitizeText(req.body.location || '', 200);
  const notes = sanitizeText(req.body.notes || '', 1000);
  const panelIds = Array.isArray(req.body.panelMemberIds) ? req.body.panelMemberIds.map(parseId).filter(Boolean) : [];

  if (!scheduledAt || Number.isNaN(scheduledAt) || scheduledAt < Date.now() - 60000) {
    return fail(res, 400, 'Provide a valid future date and time for the interview.');
  }
  if (!timezone) return fail(res, 400, 'Time zone is required.');

  // Verify every panel member belongs to the same company
  for (const pid of panelIds) {
    const member = db.prepare("SELECT 1 FROM company_members WHERE company_id=? AND user_id=? AND membership_status='active'").get(appRow.company_id, pid);
    if (!member) return fail(res, 400, `Panel member ID ${pid} does not belong to your company.`);
  }

  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO interviews(application_id, job_id, candidate_id, company_id, scheduled_by, scheduled_at, duration_minutes, timezone, type, meeting_url, location, notes, status, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Scheduled', ?, ?)
  `).run(appId, appRow.job_id, appRow.user_id, appRow.company_id, req.user.id, scheduledAt, durationMinutes, timezone, type, meetingUrl, location, notes, now, now);

  const interviewId = Number(info.lastInsertRowid);
  const insPanel = db.prepare('INSERT OR IGNORE INTO interview_panel(interview_id, interviewer_id) VALUES(?, ?)');
  panelIds.forEach((pid) => insPanel.run(interviewId, pid));

  // Automatically move application into Interview stage if currently Applied / Under Review / Shortlisted
  if (['Applied', 'Under Review', 'Shortlisted'].includes(appRow.status)) {
    db.prepare("UPDATE applications SET status='Interview', updated_at=? WHERE id=?").run(now, appId);
    db.prepare(`
      INSERT INTO application_events(application_id, actor_id, actor_name, actor_role, previous_status, new_status, note, created_at)
      VALUES(?, ?, ?, ?, ?, 'Interview', ?, ?)
    `).run(appId, req.user.id, req.user.name, req.user.role, appRow.status, `Interview scheduled (${type}).`, now);
  }

  // Notify candidate and panel members
  notify({
    recipientId: appRow.user_id,
    actorId: req.user.id,
    type: 'interview_scheduled',
    title: `Interview Invitation: ${appRow.job_title}`,
    message: `${appRow.company} scheduled a ${type} interview on ${new Date(scheduledAt).toLocaleString()} (${timezone}).`,
    resourceType: 'interview',
    resourceId: interviewId,
  });
  for (const pid of panelIds) {
    if (pid !== req.user.id) {
      notify({
        recipientId: pid,
        actorId: req.user.id,
        type: 'interview_assigned',
        title: `Interview Panel Assignment`,
        message: `You are on the interview panel for ${appRow.name} (${appRow.job_title}).`,
        resourceType: 'interview',
        resourceId: interviewId,
      });
    }
  }

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: appRow.company_id, action: 'interview_scheduled', entityType: 'interview', entityId: interviewId });
  return ok(res, getInterviewWithPanel(interviewId), 'Interview scheduled successfully.', 201);
});

// GET /interviews — Scoped to current user
router.get('/interviews', auth(), (req, res) => {
  let rows = [];
  if (req.user.role === 'super_admin') {
    rows = db.prepare('SELECT id FROM interviews ORDER BY scheduled_at ASC').all();
  } else if (req.user.role === 'candidate') {
    rows = db.prepare('SELECT id FROM interviews WHERE candidate_id=? ORDER BY scheduled_at ASC').all(req.user.id);
  } else if (req.user.role === 'interviewer') {
    rows = db.prepare(`
      SELECT i.id FROM interviews i
      JOIN interview_panel ip ON ip.interview_id = i.id
      WHERE ip.interviewer_id=?
      ORDER BY i.scheduled_at ASC
    `).all(req.user.id);
  } else if (req.user.companyId) {
    rows = db.prepare('SELECT id FROM interviews WHERE company_id=? ORDER BY scheduled_at ASC').all(req.user.companyId);
  }

  const list = rows.map((r) => {
    const iv = getInterviewWithPanel(r.id);
    if (req.user.role !== 'candidate') {
      iv.feedbackCount = db.prepare('SELECT COUNT(*) c FROM interview_feedback WHERE interview_id=?').get(iv.id).c;
      iv.myFeedbackSubmitted = !!db.prepare('SELECT 1 FROM interview_feedback WHERE interview_id=? AND interviewer_id=?').get(iv.id, req.user.id);
    }
    return iv;
  });

  return ok(res, list);
});

// GET /interviews/:id
router.get('/interviews/:id', auth(), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid interview ID.');
  const iv = getInterviewWithPanel(id);
  if (!iv) return fail(res, 404, 'Interview not found.');
  if (!canViewInterview(req.user, iv)) return fail(res, 403, 'You do not have permission to view this interview.');

  if (req.user.role === 'candidate') {
    delete iv.notes;
  } else {
    iv.feedbacks = db.prepare(`
      SELECT f.*, u.name AS interviewer_name
      FROM interview_feedback f JOIN users u ON u.id = f.interviewer_id
      WHERE f.interview_id=? ORDER BY f.submitted_at DESC
    `).all(id);
  }
  return ok(res, iv);
});

// GET /interviews/:id/ics — Calendar .ics download (Bonus +3)
router.get('/interviews/:id/ics', auth(), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid interview ID.');
  const iv = getInterviewWithPanel(id);
  if (!iv) return fail(res, 404, 'Interview not found.');
  if (!canViewInterview(req.user, iv)) return fail(res, 403, 'Access denied.');

  const toIcsDate = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const start = toIcsDate(iv.scheduled_at);
  const end = toIcsDate(iv.scheduled_at + (iv.duration_minutes || 45) * 60000);
  const loc = (iv.meeting_url || iv.location || 'Online').replace(/[\r\n]/g, ' ');
  const summary = `Interview: ${iv.job_title} at ${iv.company_name}`.replace(/[\r\n]/g, ' ');

  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Rozgaar Job Portal//Interview Scheduler//EN',
    'BEGIN:VEVENT',
    `UID:rozgaar-interview-${iv.id}@rozgaar.pk`,
    `DTSTAMP:${toIcsDate(Date.now())}`,
    `DTSTART:${start}`,
    `DTEND:${end}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:Type: ${iv.type} (${iv.timezone})`,
    `LOCATION:${loc}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="interview-${iv.id}.ics"`);
  return res.send(ics);
});

// PATCH /interviews/:id — Reschedule or update interview
router.patch('/interviews/:id', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid interview ID.');
  const iv = db.prepare('SELECT * FROM interviews WHERE id=?').get(id);
  if (!iv) return fail(res, 404, 'Interview not found.');
  if (iv.company_id !== req.user.companyId) return fail(res, 403, 'Access denied.');
  if (iv.status === 'Cancelled') return fail(res, 400, 'Cannot update a cancelled interview.');

  const scheduledAt = req.body.scheduledAt ? new Date(req.body.scheduledAt).getTime() : iv.scheduled_at;
  const timezone = req.body.timezone !== undefined ? sanitizeText(req.body.timezone, 60) : iv.timezone;
  const type = ['Video', 'Phone', 'In-person', 'Technical'].includes(req.body.type) ? req.body.type : iv.type;
  const meetingUrl = req.body.meetingUrl !== undefined ? sanitizeText(req.body.meetingUrl, 400) : iv.meeting_url;
  const location = req.body.location !== undefined ? sanitizeText(req.body.location, 200) : iv.location;
  const notes = req.body.notes !== undefined ? sanitizeText(req.body.notes, 1000) : iv.notes;
  const status = req.body.scheduledAt && scheduledAt !== iv.scheduled_at ? 'Rescheduled' : (['Scheduled', 'Rescheduled', 'Completed'].includes(req.body.status) ? req.body.status : iv.status);

  if (!scheduledAt || Number.isNaN(scheduledAt)) return fail(res, 400, 'Invalid interview date/time.');

  db.prepare(`
    UPDATE interviews SET scheduled_at=?, timezone=?, type=?, meeting_url=?, location=?, notes=?, status=?, updated_at=?
    WHERE id=?
  `).run(scheduledAt, timezone, type, meetingUrl, location, notes, status, Date.now(), id);

  notify({
    recipientId: iv.candidate_id,
    actorId: req.user.id,
    type: 'interview_updated',
    title: 'Interview Updated',
    message: `Your interview schedule was updated (${status}): ${new Date(scheduledAt).toLocaleString()} (${timezone}).`,
    resourceType: 'interview',
    resourceId: id,
  });

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: iv.company_id, action: 'interview_updated', entityType: 'interview', entityId: id });
  return ok(res, getInterviewWithPanel(id), 'Interview updated.');
});

// PATCH /interviews/:id/cancel
router.patch('/interviews/:id/cancel', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid interview ID.');
  const iv = db.prepare('SELECT * FROM interviews WHERE id=?').get(id);
  if (!iv) return fail(res, 404, 'Interview not found.');
  if (iv.company_id !== req.user.companyId) return fail(res, 403, 'Access denied.');

  db.prepare("UPDATE interviews SET status='Cancelled', updated_at=? WHERE id=?").run(Date.now(), id);
  notify({
    recipientId: iv.candidate_id,
    actorId: req.user.id,
    type: 'interview_cancelled',
    title: 'Interview Cancelled',
    message: `Your scheduled interview has been cancelled. ${sanitizeText(req.body.reason || '', 200)}`,
    resourceType: 'interview',
    resourceId: id,
  });
  const panel = db.prepare('SELECT interviewer_id FROM interview_panel WHERE interview_id=?').all(id);
  for (const p of panel) {
    if (p.interviewer_id !== req.user.id) {
      notify({
        recipientId: p.interviewer_id,
        actorId: req.user.id,
        type: 'interview_cancelled',
        title: 'Interview Cancelled',
        message: `Interview #${id} has been cancelled.`,
        resourceType: 'interview',
        resourceId: id,
      });
    }
  }
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: iv.company_id, action: 'interview_cancelled', entityType: 'interview', entityId: id });
  return ok(res, { id, status: 'Cancelled' }, 'Interview cancelled and participants notified.');
});

// POST /interviews/:id/feedback — Assigned Interviewer (or company staff on panel) submits structured evaluation
router.post('/interviews/:id/feedback', auth(), requireRoles('interviewer', 'hiring_manager', 'recruiter', 'company_admin'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid interview ID.');
  const iv = db.prepare('SELECT * FROM interviews WHERE id=?').get(id);
  if (!iv) return fail(res, 404, 'Interview not found.');
  if (iv.company_id !== req.user.companyId) return fail(res, 403, 'Access denied.');

  if (req.user.role === 'interviewer') {
    const assigned = db.prepare('SELECT 1 FROM interview_panel WHERE interview_id=? AND interviewer_id=?').get(id, req.user.id);
    if (!assigned) return fail(res, 403, 'You are not assigned to this interview panel.');
  }

  const rating = Number(req.body.rating);
  const technicalScore = Number(req.body.technicalScore ?? rating);
  const communicationScore = Number(req.body.communicationScore ?? rating);
  const strengths = sanitizeText(req.body.strengths, 1500);
  const concerns = sanitizeText(req.body.concerns || '', 1500);
  const recommendation = ['Strong Hire', 'Hire', 'Hold', 'No Hire'].includes(req.body.recommendation) ? req.body.recommendation : '';

  if (!(rating >= 1 && rating <= 5) || !(technicalScore >= 1 && technicalScore <= 5) || !(communicationScore >= 1 && communicationScore <= 5)) {
    return fail(res, 400, 'Ratings must be between 1 and 5.');
  }
  if (!strengths || !recommendation) {
    return fail(res, 400, 'Strengths and hiring recommendation are required.');
  }

  const now = Date.now();
  db.prepare(`
    INSERT INTO interview_feedback(interview_id, interviewer_id, rating, technical_score, communication_score, strengths, concerns, recommendation, submitted_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(interview_id, interviewer_id) DO UPDATE SET
      rating=excluded.rating, technical_score=excluded.technical_score, communication_score=excluded.communication_score,
      strengths=excluded.strengths, concerns=excluded.concerns, recommendation=excluded.recommendation, submitted_at=excluded.submitted_at
  `).run(id, req.user.id, rating, technicalScore, communicationScore, strengths, concerns, recommendation, now);

  if (iv.status === 'Scheduled' || iv.status === 'Rescheduled') {
    db.prepare("UPDATE interviews SET status='Completed', updated_at=? WHERE id=?").run(now, id);
  }

  // Notify Hiring Manager & Recruiter
  const managers = db.prepare(`
    SELECT user_id FROM company_members
    WHERE company_id=? AND membership_status='active' AND role IN ('recruiter','hiring_manager','company_admin')
  `).all(iv.company_id);
  for (const m of managers) {
    if (m.user_id !== req.user.id) {
      notify({
        recipientId: m.user_id,
        actorId: req.user.id,
        type: 'feedback_submitted',
        title: 'Interview Feedback Submitted',
        message: `${req.user.name} submitted feedback (${recommendation}, ${rating}/5).`,
        resourceType: 'application',
        resourceId: iv.application_id,
      });
    }
  }

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, companyId: iv.company_id, action: 'interview_feedback_submitted', entityType: 'interview', entityId: id });
  return ok(res, { interviewId: id, rating, recommendation }, 'Interview feedback submitted.', 201);
});

// GET /interviews/:id/feedback — Authorized company staff ONLY (Candidate MUST get 403!)
router.get('/interviews/:id/feedback', auth(), requireRoles('company_admin', 'recruiter', 'hiring_manager', 'interviewer', 'super_admin'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid interview ID.');
  const iv = db.prepare('SELECT * FROM interviews WHERE id=?').get(id);
  if (!iv) return fail(res, 404, 'Interview not found.');
  if (req.user.role !== 'super_admin' && iv.company_id !== req.user.companyId) {
    return fail(res, 403, 'Access denied.');
  }
  if (req.user.role === 'interviewer') {
    const assigned = db.prepare('SELECT 1 FROM interview_panel WHERE interview_id=? AND interviewer_id=?').get(id, req.user.id);
    if (!assigned) return fail(res, 403, 'You are not assigned to this interview.');
  }

  const rows = db.prepare(`
    SELECT f.*, u.name AS interviewer_name, u.role AS interviewer_role
    FROM interview_feedback f
    JOIN users u ON u.id = f.interviewer_id
    WHERE f.interview_id=?
    ORDER BY f.submitted_at DESC
  `).all(id);
  return ok(res, rows);
});

module.exports = router;

const router = require('express').Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { ok, fail, parseId, sanitizeText, notify } = require('../utils/helpers');

// GET /notifications
router.get('/notifications', auth(), (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM notifications WHERE recipient_id=? ORDER BY created_at DESC LIMIT 60
  `).all(req.user.id);
  const unreadCount = db.prepare('SELECT COUNT(*) c FROM notifications WHERE recipient_id=? AND is_read=0').get(req.user.id).c;
  return ok(res, {
    items: rows.map((r) => ({ ...r, isRead: !!r.is_read })),
    unreadCount,
  });
});

// PATCH /notifications/:id/read
router.patch('/notifications/:id/read', auth(), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid notification ID.');
  const info = db.prepare('UPDATE notifications SET is_read=1 WHERE id=? AND recipient_id=?').run(id, req.user.id);
  if (!info.changes) return fail(res, 404, 'Notification not found.');
  return ok(res, { id, isRead: true }, 'Marked as read.');
});

// PATCH /notifications/read-all
router.patch('/notifications/read-all', auth(), (req, res) => {
  db.prepare('UPDATE notifications SET is_read=1 WHERE recipient_id=? AND is_read=0').run(req.user.id);
  return ok(res, { allRead: true }, 'All notifications marked as read.');
});

// DELETE /notifications/:id
router.delete('/notifications/:id', auth(), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid notification ID.');
  const info = db.prepare('DELETE FROM notifications WHERE id=? AND recipient_id=?').run(id, req.user.id);
  if (!info.changes) return fail(res, 404, 'Notification not found.');
  return ok(res, { deleted: true }, 'Notification dismissed.');
});

// GET /conversations — Conversations visible to current user
router.get('/conversations', auth(), (req, res) => {
  let rows = [];
  if (req.user.role === 'candidate') {
    rows = db.prepare(`
      SELECT cv.*, c.name AS company_name, j.title AS job_title,
             (SELECT body FROM messages m WHERE m.conversation_id=cv.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
      FROM conversations cv
      JOIN companies c ON c.id = cv.company_id
      LEFT JOIN applications a ON a.id = cv.application_id
      LEFT JOIN jobs j ON j.id = a.job_id
      WHERE cv.candidate_id=?
      ORDER BY cv.updated_at DESC
    `).all(req.user.id);
  } else if (req.user.companyId) {
    rows = db.prepare(`
      SELECT cv.*, u.name AS candidate_name, c.name AS company_name, j.title AS job_title,
             (SELECT body FROM messages m WHERE m.conversation_id=cv.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
      FROM conversations cv
      JOIN users u ON u.id = cv.candidate_id
      JOIN companies c ON c.id = cv.company_id
      LEFT JOIN applications a ON a.id = cv.application_id
      LEFT JOIN jobs j ON j.id = a.job_id
      WHERE cv.company_id=?
      ORDER BY cv.updated_at DESC
    `).all(req.user.companyId);
  }
  return ok(res, rows);
});

// POST /conversations — Start or fetch a conversation for an application
router.post('/conversations', auth(), (req, res) => {
  const applicationId = parseId(req.body.applicationId);
  if (!applicationId) return fail(res, 400, 'Application ID is required.');
  const appRow = db.prepare(`
    SELECT a.*, j.company_id, j.title AS job_title FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.id=?
  `).get(applicationId);
  if (!appRow) return fail(res, 404, 'Application not found.');

  const isCandidate = req.user.id === appRow.user_id;
  const isStaff = req.user.companyId && req.user.companyId === appRow.company_id && ['company_admin', 'recruiter', 'hiring_manager'].includes(req.user.role);
  if (!isCandidate && !isStaff) return fail(res, 403, 'Not authorized for this conversation.');

  let conv = db.prepare('SELECT * FROM conversations WHERE application_id=?').get(applicationId);
  if (!conv) {
    const now = Date.now();
    const info = db.prepare(`
      INSERT INTO conversations(application_id, company_id, candidate_id, subject, updated_at, created_at)
      VALUES(?, ?, ?, ?, ?, ?)
    `).run(applicationId, appRow.company_id, appRow.user_id, `Application: ${appRow.job_title}`, now, now);
    conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(info.lastInsertRowid);
  }
  return ok(res, conv);
});

function canAccessConversation(user, conv) {
  if (!user || !conv) return false;
  if (user.id === conv.candidate_id) return true;
  return user.companyId === conv.company_id && ['company_admin', 'recruiter', 'hiring_manager'].includes(user.role);
}

// GET /conversations/:id/messages
router.get('/conversations/:id/messages', auth(), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid conversation ID.');
  const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(id);
  if (!conv) return fail(res, 404, 'Conversation not found.');
  if (!canAccessConversation(req.user, conv)) return fail(res, 403, 'Access denied.');

  const msgs = db.prepare(`
    SELECT m.*, u.name AS sender_name, u.role AS sender_role
    FROM messages m JOIN users u ON u.id = m.sender_id
    WHERE m.conversation_id=? ORDER BY m.created_at ASC
  `).all(id);
  return ok(res, msgs);
});

// POST /conversations/:id/messages
router.post('/conversations/:id/messages', auth(), (req, res) => {
  const id = parseId(req.params.id);
  const body = sanitizeText(req.body.body, 2000);
  if (!id) return fail(res, 400, 'Invalid conversation ID.');
  if (!body) return fail(res, 400, 'Message cannot be empty.');
  const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(id);
  if (!conv) return fail(res, 404, 'Conversation not found.');
  if (!canAccessConversation(req.user, conv)) return fail(res, 403, 'Access denied.');

  const now = Date.now();
  const info = db.prepare('INSERT INTO messages(conversation_id, sender_id, body, created_at) VALUES(?, ?, ?, ?)').run(id, req.user.id, body, now);
  db.prepare('UPDATE conversations SET updated_at=? WHERE id=?').run(now, id);

  if (req.user.id === conv.candidate_id) {
    const recruiters = db.prepare("SELECT user_id FROM company_members WHERE company_id=? AND membership_status='active' AND role IN ('recruiter','company_admin')").all(conv.company_id);
    for (const r of recruiters) {
      notify({
        recipientId: r.user_id,
        actorId: req.user.id,
        type: 'new_message',
        title: 'New Message from Candidate',
        message: `${req.user.name}: ${body.slice(0, 80)}`,
        resourceType: 'conversation',
        resourceId: id,
      });
    }
  } else {
    notify({
      recipientId: conv.candidate_id,
      actorId: req.user.id,
      type: 'new_message',
      title: 'New Message from Employer',
      message: `${req.user.name}: ${body.slice(0, 80)}`,
      resourceType: 'conversation',
      resourceId: id,
    });
  }

  return ok(res, {
    id: Number(info.lastInsertRowid),
    conversation_id: id,
    sender_id: req.user.id,
    sender_name: req.user.name,
    body,
    created_at: now,
  }, 'Message sent.', 201);
});

module.exports = router;

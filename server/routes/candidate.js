const router = require('express').Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const { auth, requireRoles } = require('../middleware/auth');
const {
  ok,
  fail,
  parseId,
  parseJson,
  sanitizeText,
  extractSkillsFromText,
  auditLog,
} = require('../utils/helpers');

const UPLOAD_DIR = process.env.VERCEL ? '/tmp/rozgaar-uploads' : path.join(__dirname, '..', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_RESUME_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
      cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const isResume = ALLOWED_RESUME_MIMES.has(file.mimetype) && ['.pdf', '.doc', '.docx', '.txt'].includes(ext);
    const isImage = ALLOWED_IMAGE_MIMES.has(file.mimetype) && ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
    if (!isResume && !isImage) {
      return cb(new Error('Only PDF, DOC, DOCX, TXT resumes or PNG, JPG, WEBP images under 5MB are allowed.'));
    }
    cb(null, true);
  },
});

function computeProfileCompletion(user, profile, resumeCount) {
  let score = 0;
  if (user.name) score += 10;
  if (user.phone) score += 10;
  if (profile.headline) score += 15;
  if (profile.summary) score += 15;
  if (profile.skills && profile.skills.length > 0) score += 15;
  if (profile.education && profile.education.length > 0) score += 10;
  if (profile.experience && profile.experience.length > 0) score += 10;
  if (resumeCount > 0) score += 15;
  return Math.min(100, score);
}

function formatProfile(userId) {
  const user = db.prepare('SELECT id, name, email, phone, avatar_url, email_verified FROM users WHERE id=?').get(userId);
  if (!user) return null;
  let row = db.prepare('SELECT * FROM candidate_profiles WHERE user_id=?').get(userId);
  if (!row) {
    db.prepare('INSERT OR IGNORE INTO candidate_profiles(user_id, updated_at) VALUES(?, ?)').run(userId, Date.now());
    row = db.prepare('SELECT * FROM candidate_profiles WHERE user_id=?').get(userId);
  }
  const resumeCount = db.prepare('SELECT COUNT(*) c FROM resumes WHERE candidate_id=?').get(userId).c;
  const profile = {
    userId: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone || '',
    avatarUrl: user.avatar_url || '',
    emailVerified: !!user.email_verified,
    headline: row.headline || '',
    summary: row.summary || '',
    skills: parseJson(row.skills, []),
    education: parseJson(row.education, []),
    experience: parseJson(row.experience, []),
    certifications: parseJson(row.certifications, []),
    portfolioLinks: parseJson(row.portfolio_links, []),
    preferences: parseJson(row.preferences, { preferredLocation: '', preferredType: 'Full-time', workplaceMode: 'Any', expectedSalary: 0 }),
    visibility: row.visibility || 'public',
    updatedAt: row.updated_at,
  };
  profile.completion = computeProfileCompletion(user, profile, resumeCount);
  return profile;
}

// GET /candidate/profile
router.get('/candidate/profile', auth(), requireRoles('candidate'), (req, res) => {
  return ok(res, formatProfile(req.user.id));
});

// PUT /candidate/profile
router.put('/candidate/profile', auth(), requireRoles('candidate'), (req, res) => {
  const now = Date.now();
  const existing = formatProfile(req.user.id);

  const headline = req.body.headline !== undefined ? sanitizeText(req.body.headline, 180) : existing.headline;
  const summary = req.body.summary !== undefined ? sanitizeText(req.body.summary, 3000) : existing.summary;
  const skills = Array.isArray(req.body.skills)
    ? Array.from(new Set(req.body.skills.map((s) => sanitizeText(s, 50)).filter(Boolean)))
    : existing.skills;
  const education = Array.isArray(req.body.education) ? req.body.education.slice(0, 15) : existing.education;
  const experience = Array.isArray(req.body.experience) ? req.body.experience.slice(0, 20) : existing.experience;
  const certifications = Array.isArray(req.body.certifications) ? req.body.certifications.slice(0, 15) : existing.certifications;
  const portfolioLinks = Array.isArray(req.body.portfolioLinks) ? req.body.portfolioLinks.slice(0, 10) : existing.portfolioLinks;
  const preferences = req.body.preferences && typeof req.body.preferences === 'object'
    ? { ...existing.preferences, ...req.body.preferences }
    : existing.preferences;
  const visibility = ['public', 'recruiters_only', 'private'].includes(req.body.visibility)
    ? req.body.visibility
    : existing.visibility;

  if (req.body.name || req.body.phone !== undefined) {
    const newName = req.body.name ? sanitizeText(req.body.name, 100) : existing.name;
    const newPhone = req.body.phone !== undefined ? sanitizeText(req.body.phone, 30) : existing.phone;
    db.prepare('UPDATE users SET name=?, phone=? WHERE id=?').run(newName, newPhone, req.user.id);
  }

  db.prepare(`
    INSERT INTO candidate_profiles(user_id, headline, summary, skills, education, experience, certifications, portfolio_links, preferences, visibility, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      headline=excluded.headline, summary=excluded.summary, skills=excluded.skills,
      education=excluded.education, experience=excluded.experience, certifications=excluded.certifications,
      portfolio_links=excluded.portfolio_links, preferences=excluded.preferences,
      visibility=excluded.visibility, updated_at=excluded.updated_at
  `).run(
    req.user.id,
    headline,
    summary,
    JSON.stringify(skills),
    JSON.stringify(education),
    JSON.stringify(experience),
    JSON.stringify(certifications),
    JSON.stringify(portfolioLinks),
    JSON.stringify(preferences),
    visibility,
    now
  );

  auditLog({ actorId: req.user.id, actorEmail: req.user.email, action: 'candidate_profile_updated', entityType: 'candidate_profile', entityId: req.user.id });
  return ok(res, formatProfile(req.user.id), 'Candidate profile saved.');
});

// GET /candidates/:id/public — Respects visibility + application context
router.get('/candidates/:id/public', auth(false), (req, res) => {
  const targetId = parseId(req.params.id);
  if (!targetId) return fail(res, 400, 'Invalid candidate ID.');
  const profile = formatProfile(targetId);
  if (!profile) return fail(res, 404, 'Candidate not found.');

  const isSelf = req.user && req.user.id === targetId;
  const isSuper = req.user && req.user.role === 'super_admin';
  const hasCompanyApp = req.user && req.user.companyId && !!db.prepare(`
    SELECT 1 FROM applications a
    JOIN jobs j ON j.id = a.job_id
    WHERE a.user_id=? AND j.company_id=?
  `).get(targetId, req.user.companyId);

  if (profile.visibility === 'private' && !isSelf && !isSuper && !hasCompanyApp) {
    return fail(res, 403, 'This candidate profile is private.');
  }
  if (profile.visibility === 'recruiters_only' && !isSelf && !isSuper && !hasCompanyApp && !(req.user && ['company_admin', 'recruiter', 'hiring_manager'].includes(req.user.role))) {
    return fail(res, 403, 'This candidate profile is visible to recruiters only.');
  }

  return ok(res, {
    userId: profile.userId,
    name: profile.name,
    avatarUrl: profile.avatarUrl,
    headline: profile.headline,
    summary: profile.summary,
    skills: profile.skills,
    education: profile.education,
    experience: profile.experience,
    certifications: profile.certifications,
    portfolioLinks: profile.portfolioLinks,
    preferences: profile.preferences,
    visibility: profile.visibility,
    ...(isSelf || isSuper || hasCompanyApp ? { email: profile.email, phone: profile.phone } : {}),
  });
});

// POST /uploads/auth — Generate signed ImageKit upload authentication parameters server-side (PDF Section 10)
router.post('/uploads/auth', auth(), (req, res) => {
  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY || '';
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY || '';
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT || '';

  if (!publicKey || !privateKey || !urlEndpoint || privateKey.includes('your_imagekit')) {
    return ok(res, { enabled: false, fallbackLocal: true }, 'ImageKit not configured; use local upload endpoint.');
  }

  const token = crypto.randomBytes(16).toString('hex');
  const expire = Math.floor(Date.now() / 1000) + 1800; // 30 minutes
  const signature = crypto.createHmac('sha1', privateKey).update(token + expire).digest('hex');

  return ok(res, {
    enabled: true,
    token,
    expire,
    signature,
    publicKey,
    urlEndpoint,
  }, 'Signed upload auth generated.');
});

// POST /uploads/local — Validated local/temp file upload + lightweight skill extraction for resumes
router.post('/uploads/local', auth(), (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) return fail(res, 400, err.message || 'File upload failed.');
    if (!req.file) return fail(res, 400, 'Please choose a file to upload.');

    let extractedSkills = [];
    let extractedText = '';
    try {
      const buf = fs.readFileSync(req.file.path);
      // Extract readable ASCII text safely from TXT/PDF/DOCX bytes without crashing on binary files
      extractedText = buf.toString('utf8').replace(/[^\x20-\x7E\n\r]/g, ' ').replace(/\s+/g, ' ').slice(0, 4000);
      extractedSkills = extractSkillsFromText(extractedText);
    } catch {
      extractedText = '';
      extractedSkills = [];
    }

    const fileId = req.file.filename;
    return ok(res, {
      url: `/api/v1/uploads/files/${encodeURIComponent(fileId)}`,
      fileId,
      fileName: sanitizeText(req.file.originalname, 180),
      mimeType: req.file.mimetype,
      size: req.file.size,
      extractedSkills,
      extractedText: extractedText.slice(0, 500),
    }, 'File uploaded securely.', 201);
  });
});

// Serve uploaded files safely (only images publicly or authenticated owners/company staff)
router.get('/uploads/files/:filename', auth(false), (req, res) => {
  const safeName = path.basename(req.params.filename || '');
  const filePath = path.join(UPLOAD_DIR, safeName);
  if (!safeName || !fs.existsSync(filePath)) return fail(res, 404, 'File not found.');

  // If this file is registered as a resume, enforce ownership/company-applicant check
  const resume = db.prepare('SELECT * FROM resumes WHERE file_id=?').get(safeName);
  if (resume) {
    if (!req.user) return fail(res, 401, 'Authentication required to access resumes.');
    const isOwner = req.user.id === resume.candidate_id;
    const isSuper = req.user.role === 'super_admin';
    const isApplicantCompany = req.user.companyId && !!db.prepare(`
      SELECT 1 FROM applications a JOIN jobs j ON j.id=a.job_id
      WHERE a.user_id=? AND j.company_id=?
    `).get(resume.candidate_id, req.user.companyId);
    if (!isOwner && !isSuper && !isApplicantCompany) {
      return fail(res, 403, 'You do not have permission to access this resume.');
    }
  }
  return res.sendFile(filePath);
});

// POST /resumes — Save resume metadata (ImageKit or local) + optional skill extraction
router.post('/resumes', auth(), requireRoles('candidate'), (req, res) => {
  const url = sanitizeText(req.body.url, 600);
  const fileId = sanitizeText(req.body.fileId || '', 200);
  const fileName = sanitizeText(req.body.fileName, 180);
  const mimeType = sanitizeText(req.body.mimeType || 'application/pdf', 120);
  const size = Math.max(0, Number(req.body.size) || 0);
  const extractedText = sanitizeText(req.body.extractedText || '', 2000);
  const extractedSkills = Array.isArray(req.body.extractedSkills)
    ? req.body.extractedSkills.map((s) => sanitizeText(s, 50)).filter(Boolean)
    : extractSkillsFromText(`${fileName} ${extractedText}`);

  if (!url || !fileName) return fail(res, 400, 'Resume URL and file name are required.');
  if (!ALLOWED_RESUME_MIMES.has(mimeType)) {
    return fail(res, 400, 'Unsupported resume file type. Upload PDF, DOC, DOCX, or TXT.');
  }
  if (size > 5 * 1024 * 1024) return fail(res, 400, 'Resume size must be 5MB or less.');

  const existingCount = db.prepare('SELECT COUNT(*) c FROM resumes WHERE candidate_id=?').get(req.user.id).c;
  const isDefault = req.body.isDefault || existingCount === 0 ? 1 : 0;
  if (isDefault) {
    db.prepare('UPDATE resumes SET is_default=0 WHERE candidate_id=?').run(req.user.id);
  }

  const info = db.prepare(`
    INSERT INTO resumes(candidate_id, url, file_id, file_name, mime_type, size, extracted_text, extracted_skills, is_default, uploaded_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.user.id, url, fileId, fileName, mimeType, size, extractedText, JSON.stringify(extractedSkills), isDefault, Date.now());

  const resume = db.prepare('SELECT * FROM resumes WHERE id=?').get(info.lastInsertRowid);
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, action: 'resume_uploaded', entityType: 'resume', entityId: resume.id });

  return ok(res, {
    ...resume,
    isDefault: !!resume.is_default,
    extractedSkills: parseJson(resume.extracted_skills, []),
  }, 'Resume saved.', 201);
});

// GET /candidate/resumes
router.get('/candidate/resumes', auth(), requireRoles('candidate'), (req, res) => {
  const rows = db.prepare('SELECT * FROM resumes WHERE candidate_id=? ORDER BY is_default DESC, uploaded_at DESC').all(req.user.id);
  return ok(res, rows.map((r) => ({
    ...r,
    isDefault: !!r.is_default,
    extractedSkills: parseJson(r.extracted_skills, []),
  })));
});

// PATCH /resumes/:id/default
router.patch('/resumes/:id/default', auth(), requireRoles('candidate'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid resume ID.');
  const resume = db.prepare('SELECT * FROM resumes WHERE id=? AND candidate_id=?').get(id, req.user.id);
  if (!resume) return fail(res, 404, 'Resume not found.');

  db.prepare('UPDATE resumes SET is_default=0 WHERE candidate_id=?').run(req.user.id);
  db.prepare('UPDATE resumes SET is_default=1 WHERE id=?').run(id);
  return ok(res, { id, isDefault: true }, 'Default resume updated.');
});

// GET /resumes/:id/download — Secure download / preview for owner or hiring company
router.get('/resumes/:id/download', auth(), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid resume ID.');
  const resume = db.prepare('SELECT * FROM resumes WHERE id=?').get(id);
  if (!resume) return fail(res, 404, 'Resume not found.');

  const isOwner = req.user.id === resume.candidate_id;
  const isSuper = req.user.role === 'super_admin';
  const isApplicantCompany = req.user.companyId && !!db.prepare(`
    SELECT 1 FROM applications a JOIN jobs j ON j.id=a.job_id
    WHERE a.user_id=? AND j.company_id=?
  `).get(resume.candidate_id, req.user.companyId);

  if (!isOwner && !isSuper && !isApplicantCompany) {
    return fail(res, 403, 'You do not have permission to access this resume.');
  }

  const localPath = resume.file_id ? path.join(UPLOAD_DIR, path.basename(resume.file_id)) : '';
  if (localPath && fs.existsSync(localPath)) {
    return res.download(localPath, resume.file_name);
  }
  if (resume.url && /^https?:\/\//i.test(resume.url)) {
    return res.redirect(resume.url);
  }
  // Demo seeded resume summary fallback
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${resume.file_name.replace(/[^a-zA-Z0-9._-]/g, '_')}.txt"`);
  return res.send(`Resume: ${resume.file_name}\nExtracted Skills: ${parseJson(resume.extracted_skills, []).join(', ')}\nSummary: ${resume.extracted_text || 'Candidate resume on Rozgaar.'}`);
});

// DELETE /resumes/:id
router.delete('/resumes/:id', auth(), requireRoles('candidate'), (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return fail(res, 400, 'Invalid resume ID.');
  const resume = db.prepare('SELECT * FROM resumes WHERE id=? AND candidate_id=?').get(id, req.user.id);
  if (!resume) return fail(res, 404, 'Resume not found.');

  db.prepare('DELETE FROM resumes WHERE id=?').run(id);
  if (resume.file_id) {
    const localPath = path.join(UPLOAD_DIR, path.basename(resume.file_id));
    if (fs.existsSync(localPath)) {
      try { fs.unlinkSync(localPath); } catch {}
    }
  }
  auditLog({ actorId: req.user.id, actorEmail: req.user.email, action: 'resume_deleted', entityType: 'resume', entityId: id });
  return ok(res, { deleted: true }, 'Resume deleted.');
});

module.exports = router;

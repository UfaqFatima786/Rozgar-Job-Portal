const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');

function resolveDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  const localPath = path.join(__dirname, 'rozgaar.db');
  if (process.env.VERCEL) {
    const tmpPath = '/tmp/rozgaar.db';
    if (!fs.existsSync(tmpPath) && fs.existsSync(localPath)) {
      fs.copyFileSync(localPath, tmpPath);
    }
    return tmpPath;
  }
  return localPath;
}

const dbPath = resolveDbPath();
if (dbPath !== ':memory:') {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// Migrate legacy schema if users table has the old CHECK(role IN ('seeker','employer'))
const usersTableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
if (usersTableSql && usersTableSql.sql && usersTableSql.sql.includes("CHECK(role IN ('seeker','employer'))")) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec(`
    CREATE TABLE users_new(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'candidate',
      phone TEXT DEFAULT '',
      avatar_url TEXT DEFAULT '',
      avatar_file_id TEXT DEFAULT '',
      account_status TEXT NOT NULL DEFAULT 'active',
      email_verified INTEGER NOT NULL DEFAULT 0,
      verification_token_hash TEXT DEFAULT '',
      verification_expires_at INTEGER DEFAULT 0,
      reset_token_hash TEXT DEFAULT '',
      reset_expires_at INTEGER DEFAULT 0,
      privacy_settings TEXT DEFAULT '{"showEmail":false,"showPhone":false,"profileVisibility":"public"}',
      notification_prefs TEXT DEFAULT '{"inApp":true,"email":true,"jobAlerts":true,"interviews":true}',
      created_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO users_new(id, name, email, password, role, email_verified, created_at)
      SELECT u.id, u.name, u.email, u.password,
        CASE
          WHEN EXISTS(SELECT 1 FROM admins a WHERE a.user_id = u.id) THEN 'super_admin'
          WHEN u.role = 'employer' THEN 'company_admin'
          ELSE 'candidate'
        END,
        1,
        strftime('%s','now') * 1000
      FROM users u;
    DROP TABLE users;
    ALTER TABLE users_new RENAME TO users;
  `);
  db.exec('PRAGMA foreign_keys = ON');
}

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'candidate' CHECK(role IN ('super_admin','company_admin','recruiter','hiring_manager','interviewer','candidate')),
  phone TEXT DEFAULT '',
  avatar_url TEXT DEFAULT '',
  avatar_file_id TEXT DEFAULT '',
  account_status TEXT NOT NULL DEFAULT 'active' CHECK(account_status IN ('active','suspended')),
  email_verified INTEGER NOT NULL DEFAULT 0,
  verification_token_hash TEXT DEFAULT '',
  verification_expires_at INTEGER DEFAULT 0,
  reset_token_hash TEXT DEFAULT '',
  reset_expires_at INTEGER DEFAULT 0,
  privacy_settings TEXT DEFAULT '{"showEmail":false,"showPhone":false,"profileVisibility":"public"}',
  notification_prefs TEXT DEFAULT '{"inApp":true,"email":true,"jobAlerts":true,"interviews":true}',
  created_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS admins(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS companies(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  logo_url TEXT DEFAULT '',
  logo_file_id TEXT DEFAULT '',
  description TEXT DEFAULT '',
  website TEXT DEFAULT '',
  industry TEXT DEFAULT 'Technology',
  size TEXT DEFAULT '11-50',
  location TEXT DEFAULT 'Karachi',
  benefits TEXT DEFAULT '[]',
  social_links TEXT DEFAULT '{}',
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK(verification_status IN ('pending','verified','rejected','suspended')),
  verification_reason TEXT DEFAULT '',
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS company_members(
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('company_admin','recruiter','hiring_manager','interviewer')),
  invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  membership_status TEXT NOT NULL DEFAULT 'active' CHECK(membership_status IN ('active','invited','removed')),
  joined_at INTEGER NOT NULL,
  UNIQUE(company_id, user_id)
);

CREATE TABLE IF NOT EXISTS candidate_profiles(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  headline TEXT DEFAULT '',
  summary TEXT DEFAULT '',
  skills TEXT DEFAULT '[]',
  education TEXT DEFAULT '[]',
  experience TEXT DEFAULT '[]',
  certifications TEXT DEFAULT '[]',
  portfolio_links TEXT DEFAULT '[]',
  preferences TEXT DEFAULT '{"preferredLocation":"","preferredType":"Full-time","workplaceMode":"Any","expectedSalary":0}',
  visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','recruiters_only','private')),
  dismissed_recommendations TEXT DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS resumes(
  id INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  file_id TEXT DEFAULT '',
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  extracted_text TEXT DEFAULT '',
  extracted_skills TEXT DEFAULT '[]',
  is_default INTEGER NOT NULL DEFAULT 0,
  uploaded_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS categories(
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  skills TEXT DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY,
  company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
  company TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  assigned_hiring_manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  requirements TEXT DEFAULT '[]',
  skills TEXT DEFAULT '[]',
  category TEXT NOT NULL DEFAULT 'Technology',
  type TEXT NOT NULL DEFAULT 'Full-time',
  employment_type TEXT NOT NULL DEFAULT 'Full-time',
  workplace_mode TEXT NOT NULL DEFAULT 'On-site' CHECK(workplace_mode IN ('On-site','Hybrid','Remote')),
  location TEXT NOT NULL,
  pay INTEGER NOT NULL DEFAULT 0,
  salary_min INTEGER NOT NULL DEFAULT 0,
  salary_max INTEGER NOT NULL DEFAULT 0,
  experience_level TEXT NOT NULL DEFAULT 'Mid' CHECK(experience_level IN ('Entry','Junior','Mid','Senior','Lead')),
  status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('draft','pending_approval','published','paused','closed','archived','rejected')),
  moderation_reason TEXT DEFAULT '',
  views_count INTEGER NOT NULL DEFAULT 0,
  deadline INTEGER DEFAULT 0,
  published_at INTEGER DEFAULT 0,
  employer_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS applications(
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  resume_id INTEGER REFERENCES resumes(id) ON DELETE SET NULL,
  resume_url TEXT DEFAULT '',
  resume_name TEXT DEFAULT '',
  cover_letter TEXT DEFAULT '',
  answers TEXT DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'Applied' CHECK(status IN ('Applied','Under Review','Shortlisted','Interview','Assessment','Offered','Hired','Rejected','Withdrawn')),
  source TEXT NOT NULL DEFAULT 'Direct Portal',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE(job_id, user_id)
);

CREATE TABLE IF NOT EXISTS application_events(
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT DEFAULT '',
  actor_role TEXT DEFAULT '',
  previous_status TEXT DEFAULT '',
  new_status TEXT NOT NULL,
  note TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS application_notes(
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT DEFAULT '',
  author_role TEXT DEFAULT '',
  note TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS saved(
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, job_id)
);

CREATE TABLE IF NOT EXISTS interviews(
  id INTEGER PRIMARY KEY,
  application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  candidate_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  scheduled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  scheduled_at INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 45,
  timezone TEXT NOT NULL DEFAULT 'Asia/Karachi',
  type TEXT NOT NULL DEFAULT 'Video' CHECK(type IN ('Video','Phone','In-person','Technical')),
  meeting_url TEXT DEFAULT '',
  location TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Scheduled' CHECK(status IN ('Scheduled','Rescheduled','Completed','Cancelled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS interview_panel(
  interview_id INTEGER NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  interviewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(interview_id, interviewer_id)
);

CREATE TABLE IF NOT EXISTS interview_feedback(
  id INTEGER PRIMARY KEY,
  interview_id INTEGER NOT NULL REFERENCES interviews(id) ON DELETE CASCADE,
  interviewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
  technical_score INTEGER NOT NULL DEFAULT 3 CHECK(technical_score BETWEEN 1 AND 5),
  communication_score INTEGER NOT NULL DEFAULT 3 CHECK(communication_score BETWEEN 1 AND 5),
  strengths TEXT NOT NULL DEFAULT '',
  concerns TEXT NOT NULL DEFAULT '',
  recommendation TEXT NOT NULL CHECK(recommendation IN ('Strong Hire','Hire','Hold','No Hire')),
  submitted_at INTEGER NOT NULL,
  UNIQUE(interview_id, interviewer_id)
);

CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  resource_type TEXT DEFAULT '',
  resource_id INTEGER DEFAULT 0,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations(
  id INTEGER PRIMARY KEY,
  application_id INTEGER REFERENCES applications(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  candidate_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL DEFAULT 'Application Discussion',
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(application_id)
);

CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  read_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_alerts(
  id INTEGER PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT 'My Job Alert',
  keywords TEXT DEFAULT '',
  location TEXT DEFAULT '',
  category TEXT DEFAULT '',
  employment_type TEXT DEFAULT '',
  workplace_mode TEXT DEFAULT '',
  experience_level TEXT DEFAULT '',
  salary_min INTEGER DEFAULT 0,
  frequency TEXT NOT NULL DEFAULT 'instant' CHECK(frequency IN ('instant','daily','weekly')),
  is_active INTEGER NOT NULL DEFAULT 1,
  last_notified_at INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_reports(
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  details TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewed','dismissed','actioned')),
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs(
  id INTEGER PRIMARY KEY,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_email TEXT DEFAULT '',
  company_id INTEGER DEFAULT 0,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER DEFAULT 0,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

// Add any missing columns on existing tables (safe idempotent alters)
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// Jobs extra columns for existing DB
ensureColumn('jobs', 'company_id', 'INTEGER');
ensureColumn('jobs', 'created_by', 'INTEGER');
ensureColumn('jobs', 'assigned_hiring_manager_id', 'INTEGER');
ensureColumn('jobs', 'requirements', "TEXT DEFAULT '[]'");
ensureColumn('jobs', 'skills', "TEXT DEFAULT '[]'");
ensureColumn('jobs', 'employment_type', "TEXT NOT NULL DEFAULT 'Full-time'");
ensureColumn('jobs', 'workplace_mode', "TEXT NOT NULL DEFAULT 'On-site'");
ensureColumn('jobs', 'salary_min', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('jobs', 'salary_max', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('jobs', 'experience_level', "TEXT NOT NULL DEFAULT 'Mid'");
ensureColumn('jobs', 'status', "TEXT NOT NULL DEFAULT 'published'");
ensureColumn('jobs', 'moderation_reason', "TEXT DEFAULT ''");
ensureColumn('jobs', 'views_count', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('jobs', 'deadline', 'INTEGER DEFAULT 0');
ensureColumn('jobs', 'published_at', 'INTEGER DEFAULT 0');

// Applications extra columns for existing DB
ensureColumn('applications', 'resume_id', 'INTEGER');
ensureColumn('applications', 'resume_url', "TEXT DEFAULT ''");
ensureColumn('applications', 'resume_name', "TEXT DEFAULT ''");
ensureColumn('applications', 'cover_letter', "TEXT DEFAULT ''");
ensureColumn('applications', 'answers', "TEXT DEFAULT '[]'");
ensureColumn('applications', 'status', "TEXT NOT NULL DEFAULT 'Applied'");
ensureColumn('applications', 'source', "TEXT NOT NULL DEFAULT 'Direct Portal'");
ensureColumn('applications', 'updated_at', 'INTEGER NOT NULL DEFAULT 0');

// Saved extra column
ensureColumn('saved', 'created_at', 'INTEGER NOT NULL DEFAULT 0');

// Indexes for search, filtering, and tenant queries
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_jobs_company_status ON jobs(company_id, status);
  CREATE INDEX IF NOT EXISTS idx_jobs_filters ON jobs(status, category, employment_type, workplace_mode, experience_level, location);
  CREATE INDEX IF NOT EXISTS idx_jobs_published ON jobs(published_at DESC, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_apps_job_status ON applications(job_id, status);
  CREATE INDEX IF NOT EXISTS idx_apps_user ON applications(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_interviews_company ON interviews(company_id, scheduled_at);
  CREATE INDEX IF NOT EXISTS idx_interviews_candidate ON interviews(candidate_id, scheduled_at);
  CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_id, is_read, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_company ON audit_logs(company_id, created_at DESC);
`);

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'company';
}

function seedDefaults() {
  const now = Date.now();
  const defaultPassHash = bcrypt.hashSync('Rozgaar@123', 10);

  // Platform settings defaults
  const setSetting = db.prepare('INSERT OR IGNORE INTO platform_settings(key, value) VALUES(?, ?)');
  setSetting.run('require_email_verification', 'false');
  setSetting.run('require_job_moderation', 'false');
  setSetting.run('allow_application_withdraw', 'true');
  setSetting.run('max_resume_size_mb', '5');

  // Categories & skills taxonomy
  const catCount = db.prepare('SELECT COUNT(*) c FROM categories').get().c;
  if (catCount === 0) {
    const cats = [
      ['Technology', ['React', 'JavaScript', 'TypeScript', 'Node.js', 'SQL', 'Express', 'HTML', 'CSS', 'REST API', 'Git']],
      ['Design', ['Figma', 'UI/UX', 'Design Systems', 'Prototyping', 'Wireframing', 'User Research']],
      ['Marketing', ['SEO', 'Meta Ads', 'Google Ads', 'Content Strategy', 'Copywriting', 'Analytics']],
      ['Sales', ['B2B Sales', 'CRM', 'Negotiation', 'Lead Generation', 'Account Management']],
      ['Finance', ['Accounting', 'Taxation', 'Excel', 'Financial Modeling', 'Auditing']],
      ['Education', ['Curriculum Design', 'Mathematics', 'Instruction', 'Assessment']],
      ['Healthcare', ['Patient Care', 'Clinical Records', 'Triage', 'Communication']],
    ];
    const insCat = db.prepare('INSERT OR IGNORE INTO categories(name, skills, created_at) VALUES(?, ?, ?)');
    cats.forEach(([name, skills]) => insCat.run(name, JSON.stringify(skills), now));
  }

  // Ensure demo users exist for every role in the PDF
  const ensureUser = (name, email, role, verified = 1) => {
    const existing = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (existing) return existing;
    const info = db.prepare(`
      INSERT INTO users(name, email, password, role, phone, account_status, email_verified, created_at)
      VALUES(?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(name, email, defaultPassHash, role, '+92-300-0000000', verified, now);
    return db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  };

  const superAdmin = ensureUser('Areeba Khan (Super Admin)', 'superadmin@rozgaar.pk', 'super_admin');
  db.prepare('INSERT OR IGNORE INTO admins(user_id, created_at) VALUES(?, ?)').run(superAdmin.id, now);

  const companyAdmin = ensureUser('Tariq Mahmood (Company Admin)', 'companyadmin@systemshub.pk', 'company_admin');
  const recruiter = ensureUser('Sana Rizvi (Recruiter)', 'recruiter@systemshub.pk', 'recruiter');
  const hiringMgr = ensureUser('Bilal Siddiqui (Hiring Manager)', 'manager@systemshub.pk', 'hiring_manager');
  const interviewer = ensureUser('Hira Naveed (Interviewer)', 'interviewer@systemshub.pk', 'interviewer');
  const candidate = ensureUser('Zainab Ali (Candidate)', 'candidate@rozgaar.pk', 'candidate');
  const pendingFounder = ensureUser('Hamza Tariq (Founder)', 'founder@nexatech.pk', 'candidate');

  // Candidate profile for demo candidate
  const hasProfile = db.prepare('SELECT 1 FROM candidate_profiles WHERE user_id=?').get(candidate.id);
  if (!hasProfile) {
    db.prepare(`
      INSERT INTO candidate_profiles(user_id, headline, summary, skills, education, experience, certifications, portfolio_links, preferences, visibility, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'public', ?)
    `).run(
      candidate.id,
      'Frontend & UI Engineer | React, JavaScript, Node.js',
      'Passionate web developer building accessible, responsive web applications and REST-connected dashboards.',
      JSON.stringify(['React', 'JavaScript', 'HTML', 'CSS', 'Node.js', 'SQL', 'Git', 'Figma']),
      JSON.stringify([{ degree: 'BS Computer Science', institution: 'FAST NUCES Karachi', year: '2024' }]),
      JSON.stringify([{ title: 'Junior Web Developer', company: 'Studio Nine', period: '2024 - Present', summary: 'Built modular frontend components and REST integrations.' }]),
      JSON.stringify([{ name: 'Meta Front-End Developer', issuer: 'Coursera', year: '2024' }]),
      JSON.stringify([{ label: 'GitHub', url: 'https://github.com/example' }, { label: 'Portfolio', url: 'https://example.dev' }]),
      JSON.stringify({ preferredLocation: 'Karachi', preferredType: 'Full-time', workplaceMode: 'Remote', expectedSalary: 150000 }),
      now
    );
  }

  // Ensure verified companies exist
  const ensureCompany = (name, industry, location, size, description, ownerId, status = 'verified') => {
    const slug = slugify(name);
    const existing = db.prepare('SELECT * FROM companies WHERE slug=?').get(slug);
    if (existing) return existing;
    const info = db.prepare(`
      INSERT INTO companies(name, slug, description, website, industry, size, location, benefits, social_links, verification_status, owner_id, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      name,
      slug,
      description,
      `https://${slug}.example.pk`,
      industry,
      size,
      location,
      JSON.stringify(['Health Insurance', 'Flexible Hours', 'Annual Bonus', 'Learning Budget']),
      JSON.stringify({ linkedin: `https://linkedin.com/company/${slug}` }),
      status,
      ownerId,
      now
    );
    return db.prepare('SELECT * FROM companies WHERE id=?').get(info.lastInsertRowid);
  };

  const systemsHub = ensureCompany(
    'Systems Hub',
    'Technology',
    'Karachi',
    '51-200',
    'Product engineering studio building modern web apps, cloud systems, and digital commerce platforms.',
    companyAdmin.id,
    'verified'
  );
  ensureCompany('Pixel Lane', 'Design', 'Lahore', '11-50', 'Independent product design and UX research collective.', companyAdmin.id, 'verified');
  ensureCompany('Cloudkaam', 'Technology', 'Remote', '51-200', 'Distributed cloud infrastructure and backend API engineering company.', companyAdmin.id, 'verified');
  ensureCompany('Brandwala', 'Marketing', 'Islamabad', '11-50', 'Full-funnel digital marketing and content agency.', companyAdmin.id, 'verified');
  ensureCompany('FreshMart', 'Sales', 'Karachi', '201-500', 'Fast-growing retail & grocery logistics network across Pakistan.', companyAdmin.id, 'verified');
  ensureCompany('Haseeb & Co', 'Finance', 'Lahore', '11-50', 'Chartered accounting, tax advisory, and corporate compliance firm.', companyAdmin.id, 'verified');
  ensureCompany('Bright Minds School', 'Education', 'Karachi', '51-200', 'STEM-focused secondary education network.', companyAdmin.id, 'verified');
  ensureCompany('CarePoint Clinic', 'Healthcare', 'Karachi', '51-200', 'Modern outpatient healthcare clinics with digital patient records.', companyAdmin.id, 'verified');
  ensureCompany(
    'NexaTech Labs',
    'Technology',
    'Lahore',
    '11-50',
    'AI & automation lab waiting for Super Admin verification.',
    pendingFounder.id,
    'pending'
  );

  // Company members for Systems Hub
  const ensureMember = (companyId, userId, role) => {
    db.prepare(`
      INSERT OR IGNORE INTO company_members(company_id, user_id, role, invited_by, membership_status, joined_at)
      VALUES(?, ?, ?, ?, 'active', ?)
    `).run(companyId, userId, role, companyAdmin.id, now);
  };
  ensureMember(systemsHub.id, companyAdmin.id, 'company_admin');
  ensureMember(systemsHub.id, recruiter.id, 'recruiter');
  ensureMember(systemsHub.id, hiringMgr.id, 'hiring_manager');
  ensureMember(systemsHub.id, interviewer.id, 'interviewer');

  // Ensure any existing employer/company_admin users from prior DB also have a verified company
  const legacyEmployers = db.prepare("SELECT * FROM users WHERE role='company_admin'").all();
  for (const emp of legacyEmployers) {
    const hasMember = db.prepare("SELECT 1 FROM company_members WHERE user_id=? AND membership_status='active'").get(emp.id);
    if (!hasMember) {
      const empCompany = ensureCompany(
        `${emp.name.split(' ')[0]} Ventures`,
        'Technology',
        'Karachi',
        '11-50',
        'Verified employer workspace on Rozgaar.',
        emp.id,
        'verified'
      );
      db.prepare(`
        INSERT OR IGNORE INTO company_members(company_id, user_id, role, invited_by, membership_status, joined_at)
        VALUES(?, ?, 'company_admin', ?, 'active', ?)
      `).run(empCompany.id, emp.id, emp.id, now);
    }
  }

  // Seed jobs if empty, or backfill company_id & new fields on legacy jobs
  const jobCount = db.prepare('SELECT COUNT(*) c FROM jobs').get().c;
  if (jobCount === 0) {
    const seed = [
      {
        title: 'Frontend Developer',
        company: 'Systems Hub',
        location: 'Karachi',
        category: 'Technology',
        type: 'Full-time',
        mode: 'Hybrid',
        level: 'Junior',
        min: 150000,
        max: 210000,
        skills: ['React', 'JavaScript', 'HTML', 'CSS', 'REST API'],
        reqs: ['1+ year building React or modern JS interfaces', 'Solid understanding of responsive CSS & accessibility', 'Experience integrating REST APIs'],
        desc: 'Build fast, accessible interfaces in React with a product team of eight engineers and designers.',
      },
      {
        title: 'UI/UX Designer',
        company: 'Pixel Lane',
        location: 'Lahore',
        category: 'Design',
        type: 'Full-time',
        mode: 'Remote',
        level: 'Mid',
        min: 120000,
        max: 165000,
        skills: ['Figma', 'UI/UX', 'Design Systems', 'Prototyping'],
        reqs: ['Portfolio of web and mobile product flows', 'Strong command of Figma components & tokens', 'Experience running usability tests'],
        desc: 'Design mobile and web flows, run user tests, and own our cross-product design system.',
      },
      {
        title: 'Digital Marketing Executive',
        company: 'Brandwala',
        location: 'Islamabad',
        category: 'Marketing',
        type: 'Full-time',
        mode: 'On-site',
        level: 'Mid',
        min: 80000,
        max: 110000,
        skills: ['Meta Ads', 'Google Ads', 'SEO', 'Analytics'],
        reqs: ['Hands-on campaign management across Meta & Google', 'Weekly funnel & ROAS reporting skills'],
        desc: 'Plan campaigns across Meta and Google and report on conversion results weekly.',
      },
      {
        title: 'Sales Officer',
        company: 'FreshMart',
        location: 'Karachi',
        category: 'Sales',
        type: 'Full-time',
        mode: 'On-site',
        level: 'Entry',
        min: 65000,
        max: 90000,
        skills: ['B2B Sales', 'Negotiation', 'CRM'],
        reqs: ['Strong field communication skills', 'Prior retail or B2B account exposure'],
        desc: 'Manage retail accounts in Karachi South and exceed monthly revenue targets.',
      },
      {
        title: 'Junior Accountant',
        company: 'Haseeb & Co',
        location: 'Lahore',
        category: 'Finance',
        type: 'Full-time',
        mode: 'On-site',
        level: 'Junior',
        min: 65000,
        max: 85000,
        skills: ['Accounting', 'Excel', 'Taxation'],
        reqs: ['B.Com / ACCA part-qualified', 'Experience with monthly reconciliations & tax filings'],
        desc: 'Handle ledgers, tax filings and monthly reconciliations for SME clients.',
      },
      {
        title: 'Math Teacher',
        company: 'Bright Minds School',
        location: 'Karachi',
        category: 'Education',
        type: 'Part-time',
        mode: 'On-site',
        level: 'Mid',
        min: 40000,
        max: 55000,
        skills: ['Mathematics', 'Curriculum Design', 'Assessment'],
        reqs: ['BS in Mathematics or Education', 'Ability to mentor Grade 8-10 students'],
        desc: 'Teach Grade 8 to 10 mathematics, three afternoons a week.',
      },
      {
        title: 'Backend Engineer',
        company: 'Cloudkaam',
        location: 'Karachi',
        category: 'Technology',
        type: 'Full-time',
        mode: 'Remote',
        level: 'Senior',
        min: 210000,
        max: 290000,
        skills: ['Node.js', 'Express', 'SQL', 'REST API', 'Git'],
        reqs: ['3+ years with Node.js REST APIs and relational/NoSQL databases', 'Strong security & RBAC design practices'],
        desc: 'Design scalable APIs in Node.js for a growing recruitment and services marketplace.',
      },
      {
        title: 'Content Writer Intern',
        company: 'Brandwala',
        location: 'Islamabad',
        category: 'Marketing',
        type: 'Internship',
        mode: 'Hybrid',
        level: 'Entry',
        min: 25000,
        max: 35000,
        skills: ['Copywriting', 'Content Strategy', 'SEO'],
        reqs: ['Strong written English', 'Eagerness to learn editorial workflows'],
        desc: 'Write blog posts and social captions with a senior editor mentoring you.',
      },
      {
        title: 'Registered Nurse',
        company: 'CarePoint Clinic',
        location: 'Karachi',
        category: 'Healthcare',
        type: 'Full-time',
        mode: 'On-site',
        level: 'Mid',
        min: 80000,
        max: 105000,
        skills: ['Patient Care', 'Clinical Records', 'Triage'],
        reqs: ['Valid PNC nursing license', '2+ years outpatient clinic experience'],
        desc: 'Support outpatient care and digital patient records in a busy clinic.',
      },
    ];
    const insJob = db.prepare(`
      INSERT INTO jobs(
        company_id, company, created_by, assigned_hiring_manager_id, title, description,
        requirements, skills, category, type, employment_type, workplace_mode, location,
        pay, salary_min, salary_max, experience_level, status, views_count, deadline, published_at, employer_id, created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    seed.forEach((s, i) => {
      const comp = db.prepare('SELECT id FROM companies WHERE name=?').get(s.company) || systemsHub;
      const ts = now - i * 864e5;
      const deadline = now + (21 - i) * 864e5;
      insJob.run(
        comp.id,
        s.company,
        recruiter.id,
        hiringMgr.id,
        s.title,
        s.desc,
        JSON.stringify(s.reqs),
        JSON.stringify(s.skills),
        s.category,
        s.type,
        s.type,
        s.mode,
        s.location,
        s.max,
        s.min,
        s.max,
        s.level,
        'published',
        24 + i * 7,
        deadline,
        ts,
        companyAdmin.id,
        ts
      );
    });
  } else {
    // Backfill legacy jobs missing company_id, salary_min/max, published_at, employment_type
    const legacyJobs = db.prepare('SELECT * FROM jobs').all();
    for (const j of legacyJobs) {
      let compId = j.company_id;
      if (!compId) {
        const compByName = db.prepare('SELECT id FROM companies WHERE lower(name)=lower(?)').get(j.company);
        if (compByName) {
          compId = compByName.id;
        } else if (j.employer_id) {
          const mem = db.prepare("SELECT company_id FROM company_members WHERE user_id=? AND membership_status='active'").get(j.employer_id);
          compId = mem ? mem.company_id : systemsHub.id;
        } else {
          compId = systemsHub.id;
        }
      }
      const empType = j.type === 'Remote' ? 'Full-time' : (j.employment_type || j.type || 'Full-time');
      const mode = j.type === 'Remote' ? 'Remote' : (j.workplace_mode || 'On-site');
      const sMin = j.salary_min || Math.round((j.pay || 50000) * 0.85);
      const sMax = j.salary_max || (j.pay || 50000);
      const pubAt = j.published_at || j.created_at || now;
      const deadline = j.deadline || (now + 30 * 864e5);
      db.prepare(`
        UPDATE jobs
        SET company_id=?, created_by=COALESCE(created_by, employer_id, ?),
            assigned_hiring_manager_id=COALESCE(assigned_hiring_manager_id, ?),
            employment_type=?, workplace_mode=?, salary_min=?, salary_max=?,
            published_at=?, deadline=?
        WHERE id=?
      `).run(compId, recruiter.id, hiringMgr.id, empType, mode, sMin, sMax, pubAt, deadline, j.id);
    }
  }

  // Seed a sample resume, application, timeline, interview, feedback, alert, and notification for demo
  const firstJob = db.prepare("SELECT * FROM jobs WHERE company_id=? AND status='published' ORDER BY id ASC LIMIT 1").get(systemsHub.id);
  const hasResume = db.prepare('SELECT * FROM resumes WHERE candidate_id=?').get(candidate.id);
  let demoResumeId = hasResume ? hasResume.id : null;
  if (!hasResume) {
    const rInfo = db.prepare(`
      INSERT INTO resumes(candidate_id, url, file_id, file_name, mime_type, size, extracted_text, extracted_skills, is_default, uploaded_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      candidate.id,
      '/api/v1/resumes/1/download',
      'demo-resume-1',
      'Zainab_Ali_Frontend_CV.pdf',
      'application/pdf',
      142800,
      'Zainab Ali Frontend Developer React JavaScript HTML CSS Node.js Git Figma REST API',
      JSON.stringify(['React', 'JavaScript', 'HTML', 'CSS', 'Node.js', 'Git', 'Figma']),
      now
    );
    demoResumeId = Number(rInfo.lastInsertRowid);
  }

  if (firstJob) {
    const existingApp = db.prepare('SELECT * FROM applications WHERE job_id=? AND user_id=?').get(firstJob.id, candidate.id);
    if (!existingApp) {
      const appInfo = db.prepare(`
        INSERT INTO applications(job_id, user_id, name, email, note, resume_id, resume_url, resume_name, cover_letter, answers, status, source, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Interview', 'Direct Portal', ?, ?)
      `).run(
        firstJob.id,
        candidate.id,
        candidate.name,
        candidate.email,
        'Built several React & Node.js applications and excited to join Systems Hub.',
        demoResumeId,
        `/api/v1/resumes/${demoResumeId}/download`,
        'Zainab_Ali_Frontend_CV.pdf',
        'I have 1.5 years of hands-on experience building accessible web interfaces in React, HTML, CSS and Node.js.',
        JSON.stringify([{ q: 'Notice period?', a: '2 weeks' }]),
        now - 3 * 864e5,
        now - 864e5
      );
      const appId = Number(appInfo.lastInsertRowid);

      const insEv = db.prepare('INSERT INTO application_events(application_id, actor_id, actor_name, actor_role, previous_status, new_status, note, created_at) VALUES(?,?,?,?,?,?,?,?)');
      insEv.run(appId, candidate.id, candidate.name, 'candidate', '', 'Applied', 'Application submitted with resume.', now - 3 * 864e5);
      insEv.run(appId, recruiter.id, recruiter.name, 'recruiter', 'Applied', 'Shortlisted', 'Strong React & accessibility portfolio.', now - 2 * 864e5);
      insEv.run(appId, recruiter.id, recruiter.name, 'recruiter', 'Shortlisted', 'Interview', 'Scheduled technical panel interview.', now - 864e5);

      db.prepare('INSERT INTO application_notes(application_id, author_id, author_name, author_role, note, created_at) VALUES(?,?,?,?,?,?)')
        .run(appId, recruiter.id, recruiter.name, 'recruiter', 'Internal note: Strong frontend fundamentals; verify state management in interview.', now - 2 * 864e5);

      const ivInfo = db.prepare(`
        INSERT INTO interviews(application_id, job_id, candidate_id, company_id, scheduled_by, scheduled_at, duration_minutes, timezone, type, meeting_url, location, notes, status, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, 45, 'Asia/Karachi', 'Video', 'https://meet.rozgaar.pk/systems-hub-frontend', 'Online', 'Technical & UI architecture round.', 'Scheduled', ?, ?)
      `).run(appId, firstJob.id, candidate.id, systemsHub.id, recruiter.id, now + 2 * 864e5, now - 864e5, now - 864e5);
      const ivId = Number(ivInfo.lastInsertRowid);
      db.prepare('INSERT OR IGNORE INTO interview_panel(interview_id, interviewer_id) VALUES(?, ?)').run(ivId, interviewer.id);

      db.prepare('INSERT INTO notifications(recipient_id, actor_id, type, title, message, resource_type, resource_id, is_read, created_at) VALUES(?,?,?,?,?,?,?,0,?)')
        .run(candidate.id, recruiter.id, 'interview_scheduled', 'Interview Scheduled', `You have a Video interview for ${firstJob.title} at Systems Hub.`, 'interview', ivId, now - 864e5);
      db.prepare('INSERT INTO notifications(recipient_id, actor_id, type, title, message, resource_type, resource_id, is_read, created_at) VALUES(?,?,?,?,?,?,?,0,?)')
        .run(interviewer.id, recruiter.id, 'interview_assigned', 'Interview Panel Assignment', `Assigned to interview ${candidate.name} for ${firstJob.title}.`, 'interview', ivId, now - 864e5);
    }
  }

  const hasAlert = db.prepare('SELECT 1 FROM job_alerts WHERE candidate_id=?').get(candidate.id);
  if (!hasAlert) {
    db.prepare(`
      INSERT INTO job_alerts(candidate_id, name, keywords, location, category, employment_type, workplace_mode, experience_level, salary_min, frequency, is_active, created_at)
      VALUES(?, 'Frontend & React Roles', 'Frontend', '', 'Technology', 'Full-time', '', '', 100000, 'instant', 1, ?)
    `).run(candidate.id, now);
  }
}

seedDefaults();

db.seedDefaults = seedDefaults;

module.exports = db;

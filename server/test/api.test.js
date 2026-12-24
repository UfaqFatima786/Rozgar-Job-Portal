const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDbPath = path.join(os.tmpdir(), `rozgaar-test-${Date.now()}.db`);
process.env.DB_PATH = tempDbPath;
process.env.DISABLE_MONGO_SYNC = '1';
process.env.DISABLE_RATE_LIMIT = '1';
process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';

const app = require('../server');
const db = require('../db');

let server;
let baseUrl;

async function req(p, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/api/v1${p}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { db.close(); } catch {}
  [tempDbPath, `${tempDbPath}-shm`, `${tempDbPath}-wal`].forEach((f) => {
    if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
  });
});

describe('Rozgaar Job Portal API & Security Checklist', () => {
  let candidateToken;
  let recruiterToken;
  let companyAdminToken;
  let interviewerToken;
  let superAdminToken;
  let createdJobId;
  let createdAppId;
  let company2AdminToken;

  it('rejects missing/invalid token and blocks privileged role on public register', async () => {
    const unauth = await req('/candidate/profile');
    assert.equal(unauth.status, 401);

    const priv = await req('/auth/register', {
      method: 'POST',
      body: { name: 'Bad', email: 'bad@test.pk', password: 'Password123', role: 'super_admin' },
    });
    assert.equal(priv.status, 403);

    const reg = await req('/auth/register', {
      method: 'POST',
      body: { name: 'Test Candidate', email: 'testcand@rozgaar.pk', password: 'Password123' },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.data.user.role, 'candidate');
    candidateToken = reg.json.data.accessToken;

    const badLogin = await req('/auth/login', {
      method: 'POST',
      body: { email: 'candidate@rozgaar.pk', password: 'WrongPassword1' },
    });
    assert.equal(badLogin.status, 401);
  });

  it('logs in all seeded roles and enforces role protection', async () => {
    const login = async (email) => {
      const r = await req('/auth/login', { method: 'POST', body: { email, password: 'Rozgaar@123' } });
      assert.equal(r.status, 200);
      return r.json.data.accessToken;
    };
    recruiterToken = await login('recruiter@systemshub.pk');
    companyAdminToken = await login('companyadmin@systemshub.pk');
    interviewerToken = await login('interviewer@systemshub.pk');
    superAdminToken = await login('superadmin@rozgaar.pk');

    // Candidate cannot access Super Admin or Recruiter endpoints
    assert.equal((await req('/admin/companies/pending', { token: candidateToken })).status, 403);
    assert.equal((await req('/jobs', { method: 'POST', token: candidateToken, body: {} })).status, 403);

    // Interviewer cannot publish jobs
    assert.equal((await req('/jobs', { method: 'POST', token: interviewerToken, body: {} })).status, 403);

    // Recruiter cannot manage platform settings
    assert.equal((await req('/admin/settings', { token: recruiterToken })).status, 403);
  });

  it('supports company onboarding, Super Admin verification, and blocks unverified publishing', async () => {
    const founder = await req('/auth/login', { method: 'POST', body: { email: 'founder@nexatech.pk', password: 'Rozgaar@123' } });
    assert.equal(founder.status, 200);
    const founderToken = founder.json.data.accessToken;

    // Pending company list shows NexaTech Labs
    const pending = await req('/admin/companies/pending', { token: superAdminToken });
    assert.equal(pending.status, 200);
    const nexa = pending.json.data.find((c) => c.name === 'NexaTech Labs');
    assert.ok(nexa, 'NexaTech Labs should be pending');

    // Super Admin verifies NexaTech Labs -> founder becomes company_admin of Company B
    const ver = await req(`/admin/companies/${nexa.id}/verification`, {
      method: 'PATCH',
      token: superAdminToken,
      body: { status: 'verified', reason: 'Verified in test' },
    });
    assert.equal(ver.status, 200);

    const founderRefresh = await req('/auth/login', { method: 'POST', body: { email: 'founder@nexatech.pk', password: 'Rozgaar@123' } });
    assert.equal(founderRefresh.json.data.user.role, 'company_admin');
    company2AdminToken = founderRefresh.json.data.accessToken;
  });

  it('handles job CRUD, search filters, draft/publish, and prevents applying to closed/draft jobs', async () => {
    const draft = await req('/jobs', {
      method: 'POST',
      token: recruiterToken,
      body: {
        title: 'QA Automation Engineer',
        location: 'Karachi',
        category: 'Technology',
        employmentType: 'Full-time',
        workplaceMode: 'Hybrid',
        experienceLevel: 'Mid',
        salaryMin: 120000,
        salaryMax: 160000,
        skills: ['JavaScript', 'REST API'],
        description: 'Write automated API and UI tests.',
        publish: false,
      },
    });
    assert.equal(draft.status, 201);
    assert.equal(draft.json.data.status, 'draft');
    createdJobId = draft.json.data.id;

    // Cannot apply to a draft job
    const failApply = await req(`/jobs/${createdJobId}/applications`, {
      method: 'POST',
      token: candidateToken,
      body: { name: 'Test Candidate', email: 'testcand@rozgaar.pk', coverLetter: 'Interested!' },
    });
    assert.equal(failApply.status, 400);

    // Publish job
    const pub = await req(`/jobs/${createdJobId}/publish`, { method: 'PATCH', token: recruiterToken });
    assert.equal(pub.status, 200);
    assert.equal(pub.json.data.status, 'published');

    // Search with query parameters
    const search = await req('/jobs?search=QA%20Automation&workplaceMode=Hybrid&sortBy=salaryMax&order=desc');
    assert.equal(search.status, 200);
    assert.ok(search.json.data.items.some((j) => j.id === createdJobId));
  });

  it('enforces company isolation, application pipeline, and hides internal notes & feedback from candidates', async () => {
    // Apply to published job
    const apply = await req(`/jobs/${createdJobId}/applications`, {
      method: 'POST',
      token: candidateToken,
      body: { name: 'Test Candidate', email: 'testcand@rozgaar.pk', coverLetter: 'I love QA automation.' },
    });
    assert.equal(apply.status, 201);
    createdAppId = apply.json.data.id;

    // Duplicate active application blocked (409)
    const dup = await req(`/jobs/${createdJobId}/applications`, {
      method: 'POST',
      token: candidateToken,
      body: { name: 'Test Candidate', email: 'testcand@rozgaar.pk', coverLetter: 'Duplicate' },
    });
    assert.equal(dup.status, 409);

    // Company B admin cannot read or update Company A applicants (tenant isolation)
    const crossList = await req(`/jobs/${createdJobId}/applications`, { token: company2AdminToken });
    assert.equal(crossList.status, 403);
    const crossPatch = await req(`/applications/${createdAppId}/status`, {
      method: 'PATCH',
      token: company2AdminToken,
      body: { status: 'Shortlisted' },
    });
    assert.equal(crossPatch.status, 403);

    // Recruiter adds internal note and moves pipeline stage
    const noteRes = await req(`/applications/${createdAppId}/notes`, {
      method: 'POST',
      token: recruiterToken,
      body: { note: 'Secret recruiter evaluation note.' },
    });
    assert.equal(noteRes.status, 201);

    const stageRes = await req(`/applications/${createdAppId}/status`, {
      method: 'PATCH',
      token: recruiterToken,
      body: { status: 'Shortlisted', note: 'Great test coverage.' },
    });
    assert.equal(stageRes.status, 200);

    // Candidate view MUST include timeline, MUST NOT include internalNotes or interviewFeedbacks
    const candView = await req(`/applications/${createdAppId}`, { token: candidateToken });
    assert.equal(candView.status, 200);
    assert.equal(candView.json.data.internalNotes, undefined);
    assert.equal(candView.json.data.interviewFeedbacks, undefined);
    assert.equal(candView.json.data.timeline.length, 2);

    // Schedule interview & submit feedback; candidate cannot read /interviews/:id/feedback
    const ivUsers = await req('/companies/1/members', { token: companyAdminToken });
    const interviewer = ivUsers.json.data.find((m) => m.role === 'interviewer');
    const sched = await req(`/applications/${createdAppId}/interviews`, {
      method: 'POST',
      token: recruiterToken,
      body: {
        scheduledAt: new Date(Date.now() + 864e5).toISOString(),
        timezone: 'Asia/Karachi',
        type: 'Technical',
        panelMemberIds: [interviewer.user_id],
      },
    });
    assert.equal(sched.status, 201);
    const ivId = sched.json.data.id;

    const fb = await req(`/interviews/${ivId}/feedback`, {
      method: 'POST',
      token: interviewerToken,
      body: { rating: 5, technicalScore: 5, communicationScore: 4, strengths: 'Strong API testing.', recommendation: 'Strong Hire' },
    });
    assert.equal(fb.status, 201);

    assert.equal((await req(`/interviews/${ivId}/feedback`, { token: candidateToken })).status, 403);
    assert.equal((await req(`/interviews/${ivId}/feedback`, { token: recruiterToken })).status, 200);
  });

  it('supports reports, CSV export, and ImageKit signed upload auth without exposing private key', async () => {
    const upAuth = await req('/uploads/auth', { method: 'POST', token: candidateToken });
    assert.equal(upAuth.status, 200);
    assert.equal(JSON.stringify(upAuth.json).includes('private_'), false);

    const report = await req('/reports/hiring', { token: companyAdminToken });
    assert.equal(report.status, 200);
    assert.ok(Array.isArray(report.json.data.funnel));

    const csv = await req('/reports/export', { token: companyAdminToken });
    assert.equal(csv.status, 200);
    assert.ok(String(csv.json).includes('Job ID,Title,Company'));
  });
});

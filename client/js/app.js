import { api, setTokens, clearTokens, hasToken } from './api.js';
import * as fx from './animations.js';
import { renderWorkspace } from './workspace.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (t) => {
  if (!t) return 'Today';
  const d = Math.floor((Date.now() - t) / 864e5);
  return d < 1 ? 'Today' : d === 1 ? '1 day ago' : d + ' days ago';
};
const fmtSalary = (j) => {
  const min = Number(j.salary_min || j.pay || 0);
  const max = Number(j.salary_max || j.pay || min);
  if (!min && !max) return 'Competitive';
  if (min === max) return `PKR ${max.toLocaleString()}/mo`;
  return `PKR ${min.toLocaleString()}–${max.toLocaleString()}/mo`;
};

const DEMO_ACCOUNTS = [
  { role: 'Platform Super Admin', email: 'superadmin@rozgaar.pk', desc: 'Verify companies, moderate jobs, manage users, categories & audit logs' },
  { role: 'Company Admin', email: 'companyadmin@systemshub.pk', desc: 'Manage Systems Hub profile, staff roles, jobs & export reports' },
  { role: 'Recruiter', email: 'recruiter@systemshub.pk', desc: 'Post/edit jobs, shortlist candidates, move pipeline & schedule interviews' },
  { role: 'Hiring Manager', email: 'manager@systemshub.pk', desc: 'Compare candidates, review feedback & approve hiring decisions' },
  { role: 'Interviewer', email: 'interviewer@systemshub.pk', desc: 'View assigned interview schedule & submit structured scorecards' },
  { role: 'Candidate', email: 'candidate@rozgaar.pk', desc: 'Profile builder, resume upload, job alerts, apply & track timeline' },
];

const S = {
  user: null,
  categories: ['Technology', 'Design', 'Marketing', 'Sales', 'Finance', 'Education', 'Healthcare'],
  cat: '',
  onlySaved: false,
  page: 1,
  limit: 8,
  totalPages: 1,
  jobs: [],
  authMode: 'login', // 'login' | 'register' | 'forgot' | 'reset' | 'verify'
  applyId: null,
  wsTab: null,
  selectedJobId: null,
  activeConvId: null,
  notifTimer: null,
};

function toast(m) {
  const t = $('#toast');
  t.textContent = m;
  fx.toastIn(t);
}
const open = (d) => fx.openDialog($(d));
const close = (d) => fx.closeDialog($(d));

/* ---------- Theme & tsParticles ---------- */
function setTheme(m) {
  document.documentElement.dataset.theme = m;
  $('#theme').textContent = m === 'dark' ? '☀️' : '🌙';
  fx.initParticles(m);
}
(() => {
  let m = null;
  try { m = localStorage.getItem('theme'); } catch (e) {}
  setTheme(m || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
})();
$('#theme').onclick = () => {
  const m = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  setTheme(m);
  fx.spin($('#theme'));
  try { localStorage.setItem('theme', m); } catch (e) {}
};

/* ---------- Views & Router ---------- */
function showView(viewId) {
  ['#viewHome', '#viewCompanies', '#viewCompanyDetail', '#viewJobDetail', '#viewHelp', '#viewWorkspace', '#viewDenied', '#viewNotFound'].forEach((id) => {
    const el = $(id);
    if (el) el.hidden = id !== viewId;
  });
  const activeEl = $(viewId);
  if (activeEl && viewId !== '#viewHome') fx.animateView(activeEl);
}

async function route() {
  const hash = (location.hash || '#home').replace(/^#/, '');
  document.querySelectorAll('.nav-link').forEach((a) => {
    const nav = a.dataset.nav;
    a.classList.toggle('active', (nav === 'home' && (hash === '' || hash === 'home' || hash === 'jobs')) || hash.startsWith(nav));
  });

  if (hash === '' || hash === 'home' || hash === 'jobs') {
    showView('#viewHome');
    if (hash === 'jobs') document.getElementById('jobs')?.scrollIntoView({ behavior: 'smooth' });
    return;
  }
  if (hash === 'companies') {
    showView('#viewCompanies');
    await loadCompanies();
    return;
  }
  if (hash.startsWith('company/')) {
    const id = hash.split('/')[1];
    showView('#viewCompanyDetail');
    await loadCompanyDetail(id);
    return;
  }
  if (hash.startsWith('job/')) {
    const id = hash.split('/')[1];
    showView('#viewJobDetail');
    await loadJobDetail(id);
    return;
  }
  if (hash === 'help') {
    showView('#viewHelp');
    renderHelpDemos();
    return;
  }
  if (hash === 'dashboard') {
    if (!S.user) {
      showView('#viewDenied');
      return;
    }
    showView('#viewWorkspace');
    await renderWorkspace(wsContext());
    return;
  }
  if (hash === 'denied') {
    showView('#viewDenied');
    return;
  }
  showView('#viewNotFound');
}

window.addEventListener('hashchange', route);

function wsContext() {
  return {
    user: S.user,
    wsTab: S.wsTab,
    set wsTab(v) { S.wsTab = v; },
    get wsTab() { return S.wsTab; },
    selectedJobId: S.selectedJobId,
    set selectedJobId(v) { S.selectedJobId = v; },
    get selectedJobId() { return S.selectedJobId; },
    toast,
    openPost: openPostDialog,
    openOnboard: () => open('#dCompanyOnboard'),
    openMessageForApp,
    refreshApp: async () => {
      await fetchMe();
      authUI();
      await renderWorkspace(wsContext());
    },
  };
}

/* ---------- Categories & Jobs Search ---------- */
async function loadCategories() {
  try {
    const rows = await api('/jobs/categories');
    if (Array.isArray(rows) && rows.length) S.categories = rows.map((r) => r.name);
  } catch {}
  renderCats();
}

function renderCats() {
  $('#cats').innerHTML = ['All', ...S.categories]
    .map((c) => `<button class="chip ${(c === 'All' ? '' : c) === S.cat ? 'on' : ''}" data-c="${c === 'All' ? '' : c}">${esc(c)}</button>`)
    .join('');
  $('#pCat').innerHTML = S.categories.map((c) => `<option>${esc(c)}</option>`).join('');
}

function getActiveFilters() {
  return {
    search: $('#q').value.trim(),
    location: $('#loc').value.trim(),
    category: S.cat,
    employmentType: $('#type').value,
    workplaceMode: $('#mode').value,
    experienceLevel: $('#exp').value,
    salaryMin: $('#salMin').value.trim(),
    datePosted: $('#datePosted').value,
    sortBy: $('#sort').value,
  };
}

function renderFilterChips() {
  const f = getActiveFilters();
  const entries = [
    ['search', 'Keyword', f.search],
    ['location', 'City', f.location],
    ['category', 'Category', f.category],
    ['employmentType', 'Type', f.employmentType],
    ['workplaceMode', 'Mode', f.workplaceMode],
    ['experienceLevel', 'Level', f.experienceLevel],
    ['salaryMin', 'Min PKR', f.salaryMin],
    ['datePosted', 'Posted', f.datePosted],
  ].filter(([, , val]) => !!val);

  const hasAny = entries.length > 0 || S.onlySaved;
  $('#clearFilters').hidden = !hasAny;
  $('#filterChips').hidden = !entries.length;
  $('#filterChips').innerHTML = entries
    .map(([key, label, val]) => `<span class="fchip">${label}: <strong>${esc(val)}</strong> <button type="button" data-clear-key="${key}" aria-label="Clear ${label}">×</button></span>`)
    .join('');
}

async function loadJobs(animate = true) {
  const f = getActiveFilters();
  const p = new URLSearchParams({
    page: String(S.page),
    limit: String(S.onlySaved ? 50 : S.limit),
    sortBy: f.sortBy || 'publishedAt',
    order: 'desc',
  });
  if (f.search) p.set('search', f.search);
  if (f.location) p.set('location', f.location);
  if (f.category) p.set('category', f.category);
  if (f.employmentType) p.set('employmentType', f.employmentType);
  if (f.workplaceMode) p.set('workplaceMode', f.workplaceMode);
  if (f.experienceLevel) p.set('experienceLevel', f.experienceLevel);
  if (f.salaryMin) p.set('salaryMin', f.salaryMin);
  if (f.datePosted) p.set('datePosted', f.datePosted);

  const data = await api('/jobs?' + p.toString());
  S.jobs = data.items || [];
  S.totalPages = data.totalPages || 1;
  renderFilterChips();
  renderJobs(animate, data.total ?? S.jobs.length);
}

function renderJobs(animate, totalCount) {
  const r = S.onlySaved ? S.jobs.filter((j) => j.saved) : S.jobs;
  const displayCount = S.onlySaved ? r.length : totalCount;
  $('#count').textContent = displayCount + (displayCount === 1 ? ' job found' : ' jobs found');
  $('#onlySaved').classList.toggle('pri', S.onlySaved);
  $('#list').innerHTML = r.length
    ? r.map((j) => `
      <article class="job">
        <div class="av">${esc((j.company || 'R')[0])}</div>
        <div>
          <button type="button" class="job-title-btn" data-open-job="${j.id}">${esc(j.title)}</button>
          <div class="meta">
            <span><strong>${esc(j.company)}</strong>${j.verification_status === 'verified' ? ' <span class="tag verified">✓ Verified</span>' : ''}</span>
            <span>${esc(j.location)}</span>
            <span class="tag">${esc(j.employment_type || j.type)}</span>
            <span class="tag">${esc(j.workplace_mode || 'On-site')}</span>
            <span class="tag">${esc(j.experience_level || 'Mid')}</span>
            <span>${fmtSalary(j)}</span>
            <span>${ago(j.published_at || j.created_at)}</span>
          </div>
        </div>
        <div class="acts">
          <button class="btn sm save ${j.saved ? 'on' : ''}" data-save="${j.id}">${j.saved ? '♥ Saved' : '♡ Save'}</button>
          <button class="btn sm" data-open-job="${j.id}">Details</button>
          <button class="btn pri sm" data-apply="${j.id}">${j.applied ? 'Applied' : 'Apply'}</button>
        </div>
      </article>`).join('')
    : '<div class="empty">No jobs match your filters. Try clearing a filter or changing keywords.</div>';

  const pag = $('#pagination');
  if (!S.onlySaved && S.totalPages > 1) {
    pag.hidden = false;
    pag.innerHTML = `
      <button class="btn sm" id="prevPage" ${S.page <= 1 ? 'disabled' : ''}>← Previous</button>
      <span class="sub" style="margin:0">Page ${S.page} of ${S.totalPages}</span>
      <button class="btn sm" id="nextPage" ${S.page >= S.totalPages ? 'disabled' : ''}>Next →</button>
    `;
    $('#prevPage').onclick = () => { S.page = Math.max(1, S.page - 1); loadJobs(); };
    $('#nextPage').onclick = () => { S.page = Math.min(S.totalPages, S.page + 1); loadJobs(); };
  } else {
    pag.hidden = true;
  }

  if (animate) fx.animateCards();
}

async function loadRecommended() {
  if (!S.user || S.user.role !== 'candidate') {
    $('#recSec').hidden = true;
    return;
  }
  try {
    const recs = await api('/jobs/recommended');
    if (!recs.length) { $('#recSec').hidden = true; return; }
    $('#recSec').hidden = false;
    $('#recList').innerHTML = recs.map((j) => `
      <article class="rec-card">
        <div class="sec-head" style="margin-bottom:0">
          <strong>${esc(j.title)}</strong>
          <span class="tag verified">${j.matchScore}% match</span>
        </div>
        <div class="sub" style="margin:0">${esc(j.company)} · ${esc(j.location)} · ${esc(j.workplace_mode)}</div>
        <div class="rec-reason">${esc((j.matchReasons || []).join(' · '))}</div>
        <div class="acts">
          <button class="btn xs pri" data-open-job="${j.id}">View &amp; Apply</button>
          <button class="btn xs" data-dismiss-rec="${j.id}">Dismiss</button>
        </div>
      </article>`).join('');
  } catch {
    $('#recSec').hidden = true;
  }
}

async function loadStats() {
  try {
    const s = await api('/stats');
    document.querySelectorAll('[data-count]').forEach((el) => fx.countUp(el, s[el.dataset.count] || 0));
  } catch {}
}

/* ---------- Job Details & Companies ---------- */
async function loadJobDetail(id) {
  const view = $('#viewJobDetail');
  view.innerHTML = '<div class="ws-card">Loading job details...</div>';
  try {
    const j = await api(`/jobs/${id}`);
    const reqs = Array.isArray(j.requirements) && j.requirements.length ? j.requirements : ['Relevant domain experience and strong collaboration skills.'];
    const skills = Array.isArray(j.skills) ? j.skills : [];
    view.innerHTML = `
      <div class="sec-head">
        <button class="btn sm" data-nav="home">← Back to jobs</button>
        <div class="acts">
          <button class="btn sm save ${j.saved ? 'on' : ''}" data-save="${j.id}">${j.saved ? '♥ Saved' : '♡ Save'}</button>
          <button class="btn sm" data-report-job="${j.id}">Report job</button>
          <button class="btn pri sm" data-apply="${j.id}">${j.applied ? 'Applied ✓' : 'Apply now'}</button>
        </div>
      </div>
      <div class="ws-card">
        <div class="sec-head">
          <div>
            <h2>${esc(j.title)}</h2>
            <p class="sub" style="margin:6px 0 0">
              <a href="#company/${j.company_id}" style="font-weight:600">${esc(j.company)}</a>
              ${j.verification_status === 'verified' ? ' <span class="tag verified">✓ Verified Employer</span>' : ''}
              · ${esc(j.location)} · ${esc(j.workplace_mode)} · ${esc(j.employment_type)} · ${esc(j.experience_level)}
            </p>
          </div>
          <div style="text-align:right">
            <strong>${fmtSalary(j)}</strong>
            <div class="sub" style="margin:2px 0 0">${j.views_count || 1} views · Posted ${ago(j.published_at || j.created_at)}</div>
          </div>
        </div>
        ${skills.length ? `<div class="meta" style="margin-bottom:14px">${skills.map((s) => `<span class="tag">${esc(s)}</span>`).join('')}</div>` : ''}
        <h3>Role Overview</h3>
        <p>${esc(j.description)}</p>
        <h3>Requirements</h3>
        <ul>${reqs.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        ${j.deadline ? `<p class="sub">Application deadline: <strong>${new Date(j.deadline).toLocaleDateString()}</strong></p>` : ''}
      </div>
      ${j.company_id ? `<div class="ws-card">
        <div class="sec-head" style="margin-bottom:4px">
          <h3>About ${esc(j.company)}</h3>
          <a class="btn sm" href="#company/${j.company_id}">View Company Profile</a>
        </div>
        <p class="sub" style="margin:0">${esc(j.company_description || 'Verified company hiring on Rozgaar.')}</p>
      </div>` : ''}
    `;
  } catch (err) {
    view.innerHTML = `<div class="empty"><h2>Job unavailable</h2><p class="sub">${esc(err.message)}</p><button class="btn pri" data-nav="home">Browse jobs</button></div>`;
  }
}

async function loadCompanies() {
  const q = $('#coSearch').value.trim();
  const ind = $('#coIndustry').value;
  const p = new URLSearchParams();
  if (q) p.set('search', q);
  if (ind) p.set('industry', ind);
  const cos = await api('/companies?' + p.toString());
  $('#companiesList').innerHTML = cos.length
    ? cos.map((c) => `
      <article class="co-card">
        <div class="sec-head" style="margin-bottom:0">
          <div style="display:flex;gap:12px;align-items:center">
            <div class="av">${esc(c.name[0])}</div>
            <div>
              <strong>${esc(c.name)}</strong>
              <div class="sub" style="margin:2px 0 0">${esc(c.industry)} · ${esc(c.location)}</div>
            </div>
          </div>
          <span class="tag verified">✓ Verified</span>
        </div>
        <p class="sub" style="margin:0">${esc(c.description.slice(0, 140))}${c.description.length > 140 ? '...' : ''}</p>
        <div class="sec-head" style="margin:auto 0 0">
          <span class="tag">${c.open_jobs_count || 0} open jobs</span>
          <a class="btn xs pri" href="#company/${c.id}">View Profile</a>
        </div>
      </article>`).join('')
    : '<div class="empty">No verified companies match your search.</div>';
}

async function loadCompanyDetail(id) {
  const view = $('#viewCompanyDetail');
  view.innerHTML = '<div class="ws-card">Loading company profile...</div>';
  try {
    const c = await api(`/companies/${id}`);
    view.innerHTML = `
      <div class="sec-head">
        <button class="btn sm" data-nav="companies">← All Companies</button>
        ${c.website ? `<a class="btn sm" href="${esc(c.website)}" target="_blank" rel="noopener">Visit Website</a>` : ''}
      </div>
      <div class="ws-card">
        <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin-bottom:14px">
          <div class="av">${esc(c.name[0])}</div>
          <div>
            <h2>${esc(c.name)} ${c.verification_status === 'verified' ? '<span class="tag verified">✓ Verified</span>' : ''}</h2>
            <p class="sub" style="margin:4px 0 0">${esc(c.industry)} · ${esc(c.location)} · ${esc(c.size)} employees</p>
          </div>
        </div>
        <p>${esc(c.description)}</p>
        ${c.benefits?.length ? `<div class="meta">${c.benefits.map((b) => `<span class="tag">${esc(b)}</span>`).join('')}</div>` : ''}
      </div>
      <div class="ws-card">
        <h3>Published Vacancies (${(c.jobs || []).length})</h3>
        ${(c.jobs || []).length ? `<div class="stack-list">${c.jobs.map((j) => `
          <div class="item-row">
            <div><strong>${esc(j.title)}</strong><div class="sub" style="margin:2px 0 0">${esc(j.location)} · ${esc(j.workplace_mode)} · ${esc(j.employment_type)} · ${fmtSalary(j)}</div></div>
            <a class="btn xs pri" href="#job/${j.id}">View Job</a>
          </div>`).join('')}</div>` : '<p class="sub">No open vacancies right now.</p>'}
      </div>
    `;
  } catch (err) {
    view.innerHTML = `<div class="empty"><h2>Company not found</h2><p class="sub">${esc(err.message)}</p><button class="btn pri" data-nav="companies">Back</button></div>`;
  }
}

function renderHelpDemos() {
  $('#helpDemoAccounts').innerHTML = DEMO_ACCOUNTS.map((d) => `
    <div class="demo-item">
      <strong>${esc(d.role)}</strong>
      <code>${esc(d.email)}</code>
      <span class="sub" style="margin:2px 0">${esc(d.desc)}</span>
      <button class="btn xs pri" data-quick-login="${esc(d.email)}">Log in as ${esc(d.role.split(' ')[0])}</button>
    </div>`).join('');
}

/* ---------- Auth & Session ---------- */
async function fetchMe() {
  if (!hasToken()) { S.user = null; return; }
  try {
    const d = await api('/auth/me');
    S.user = d.user;
  } catch {
    clearTokens();
    S.user = null;
  }
}

function authUI() {
  const loggedIn = !!S.user;
  const label = loggedIn
    ? (S.user.role === 'super_admin' ? 'Super Admin' : S.user.role === 'candidate' ? 'Candidate Dashboard' : 'Team Workspace')
    : 'Log in';
  $('#authBtn').textContent = label;
  $('#signupBtn').hidden = loggedIn;
  $('#navLogout').hidden = !loggedIn;
  $('#notifBtn').hidden = !loggedIn;
  $('#msgBtn').hidden = !loggedIn || !['candidate', 'company_admin', 'recruiter', 'hiring_manager'].includes(S.user.role);
  $('#postBtn').hidden = loggedIn && !['company_admin', 'recruiter'].includes(S.user.role);
  $('#verifyBanner').hidden = !loggedIn || S.user.emailVerified;
  $('#saveAlertBtn').hidden = !(loggedIn && S.user.role === 'candidate');

  if (loggedIn) {
    loadNotificationsCount();
    if (!S.notifTimer) S.notifTimer = setInterval(loadNotificationsCount, 15000);
  } else if (S.notifTimer) {
    clearInterval(S.notifTimer);
    S.notifTimer = null;
  }
}

function setAuthMode(mode) {
  S.authMode = mode;
  $('#aErr').textContent = '';
  $('#tokenPreview').hidden = true;
  $('#nameRow').hidden = mode !== 'register';
  $('#phoneRow').hidden = mode !== 'register';
  $('#emailRow').hidden = mode === 'reset' || mode === 'verify';
  $('#passRow').hidden = mode === 'forgot' || mode === 'verify';
  $('#tokenRow').hidden = mode !== 'reset' && mode !== 'verify';
  $('#demoQuickRow').hidden = mode !== 'login';
  $('#aForgotBtn').hidden = mode !== 'login';
  $('#aSwitch').hidden = mode === 'forgot' || mode === 'reset' || mode === 'verify';

  if (mode === 'login') {
    $('#aTitle').textContent = 'Log in to Rozgaar';
    $('#aSubtitle').textContent = 'Access your Candidate, Company, or Admin workspace.';
    $('#aSubmit').textContent = 'Log in';
    $('#aSwitch').textContent = 'Create candidate account';
  } else if (mode === 'register') {
    $('#aTitle').textContent = 'Create Candidate Account';
    $('#aSubtitle').textContent = 'Public registration creates a Candidate account. Employers can submit company onboarding right after logging in.';
    $('#aSubmit').textContent = 'Create account';
    $('#aSwitch').textContent = 'I have an account';
  } else if (mode === 'forgot') {
    $('#aTitle').textContent = 'Forgot Password';
    $('#aSubtitle').textContent = 'Enter your email to generate a password reset token.';
    $('#aSubmit').textContent = 'Send reset token';
  } else if (mode === 'reset') {
    $('#aTitle').textContent = 'Reset Password';
    $('#aSubtitle').textContent = 'Enter your reset token and choose a strong new password.';
    $('#aSubmit').textContent = 'Reset password';
  } else if (mode === 'verify') {
    $('#aTitle').textContent = 'Verify Email';
    $('#aSubtitle').textContent = 'Paste your verification token below or request a fresh token.';
    $('#aSubmit').textContent = 'Verify email';
  }
}

function openAuth(mode = 'login') {
  setAuthMode(mode);
  open('#dAuth');
}

$('#authBtn').onclick = () => {
  if (!S.user) return openAuth('login');
  location.hash = 'dashboard';
};
$('#signupBtn').onclick = () => openAuth('register');
$('#aSwitch').onclick = () => setAuthMode(S.authMode === 'register' ? 'login' : 'register');
$('#aForgotBtn').onclick = () => setAuthMode('forgot');
$('#openVerifyBtn').onclick = async () => {
  openAuth('verify');
  try {
    const res = await api('/auth/resend-verification', { method: 'POST' });
    if (res.verificationTokenPreview) {
      $('#aToken').value = res.verificationTokenPreview;
      $('#tokenPreview').hidden = false;
      $('#tokenPreview').innerHTML = `Dev preview token (SMTP not configured): <code>${esc(res.verificationTokenPreview)}</code>`;
    }
  } catch (err) { $('#aErr').textContent = err.message; }
};

document.querySelectorAll('[data-demo]').forEach((b) => {
  b.onclick = () => {
    $('#aEmail').value = b.dataset.demo;
    $('#aPass').value = 'Rozgaar@123';
  };
});

$('#fAuth').onsubmit = async (e) => {
  e.preventDefault();
  $('#aErr').textContent = '';
  try {
    if (S.authMode === 'login') {
      const d = await api('/auth/login', { method: 'POST', body: { email: $('#aEmail').value, password: $('#aPass').value } });
      setTokens(d.accessToken || d.token, d.refreshToken);
      S.user = d.user;
      close('#dAuth');
      authUI();
      await Promise.all([loadJobs(false), loadRecommended()]);
      toast('Welcome, ' + S.user.name.split(' ')[0]);
      if (location.hash === '#dashboard') await renderWorkspace(wsContext());
    } else if (S.authMode === 'register') {
      const d = await api('/auth/register', {
        method: 'POST',
        body: { name: $('#aName').value, phone: $('#aPhone').value, email: $('#aEmail').value, password: $('#aPass').value },
      });
      setTokens(d.accessToken || d.token, d.refreshToken);
      S.user = d.user;
      close('#dAuth');
      authUI();
      await Promise.all([loadJobs(false), loadRecommended()]);
      toast('Candidate account created!');
      if (d.verificationTokenPreview) {
        openAuth('verify');
        $('#aToken').value = d.verificationTokenPreview;
        $('#tokenPreview').hidden = false;
        $('#tokenPreview').innerHTML = `Verification token preview: <code>${esc(d.verificationTokenPreview)}</code> — click Verify email to complete.`;
      }
    } else if (S.authMode === 'forgot') {
      const d = await api('/auth/forgot-password', { method: 'POST', body: { email: $('#aEmail').value } });
      setAuthMode('reset');
      if (d.resetTokenPreview) {
        $('#aToken').value = d.resetTokenPreview;
        $('#tokenPreview').hidden = false;
        $('#tokenPreview').innerHTML = `Reset token preview (SMTP not configured): <code>${esc(d.resetTokenPreview)}</code>`;
      }
      toast('Reset instructions generated');
    } else if (S.authMode === 'reset') {
      await api('/auth/reset-password', { method: 'POST', body: { token: $('#aToken').value, password: $('#aPass').value } });
      setAuthMode('login');
      toast('Password reset! You can log in now.');
    } else if (S.authMode === 'verify') {
      const d = await api('/auth/verify-email', { method: 'POST', body: { token: $('#aToken').value } });
      if (S.user) S.user = d.user;
      close('#dAuth');
      authUI();
      toast('Email verified!');
    }
  } catch (err) {
    $('#aErr').textContent = err.message;
  }
};

async function logout() {
  try { if (hasToken()) await api('/auth/logout', { method: 'POST', body: {} }); } catch {}
  clearTokens();
  S.user = null;
  S.wsTab = null;
  authUI();
  await Promise.all([loadJobs(false), loadRecommended()]);
  if (location.hash === '#dashboard') location.hash = 'home';
  toast('Logged out');
}
$('#navLogout').onclick = logout;

/* ---------- Notifications & Messages ---------- */
async function loadNotificationsCount() {
  if (!S.user) return;
  try {
    const d = await api('/notifications');
    const b = $('#notifBadge');
    b.textContent = d.unreadCount;
    b.hidden = !d.unreadCount;
  } catch {}
}

async function openNotifications() {
  const d = await api('/notifications');
  const b = $('#notifBadge');
  b.textContent = d.unreadCount;
  b.hidden = !d.unreadCount;
  $('#notifList').innerHTML = d.items.length
    ? d.items.map((n) => `
      <div class="item-row" style="opacity:${n.isRead ? 0.72 : 1}">
        <div>
          <strong>${esc(n.title || n.type)}</strong> ${!n.isRead ? '<span class="tag warn">New</span>' : ''}
          <div>${esc(n.message)}</div>
          <div class="sub" style="margin:2px 0 0">${ago(n.created_at)}</div>
        </div>
        <div class="acts">
          ${!n.isRead ? `<button class="btn xs" data-read-notif="${n.id}">Mark read</button>` : ''}
          <button class="btn xs danger" data-del-notif="${n.id}">Dismiss</button>
        </div>
      </div>`).join('')
    : '<p class="sub">You are all caught up — no notifications.</p>';
  open('#dNotif');
}

$('#notifBtn').onclick = openNotifications;
$('#markAllReadBtn').onclick = async () => {
  await api('/notifications/read-all', { method: 'PATCH' });
  await openNotifications();
};

async function openMessages(preselectConvId = null) {
  const convs = await api('/conversations');
  if (preselectConvId) S.activeConvId = preselectConvId;
  else if (!S.activeConvId && convs.length) S.activeConvId = convs[0].id;

  $('#convList').innerHTML = convs.length
    ? convs.map((c) => `
      <button type="button" class="conv-item ${c.id == S.activeConvId ? 'active' : ''}" data-sel-conv="${c.id}">
        <strong>${esc(c.candidate_name || c.company_name)}</strong>
        <div class="sub" style="margin:2px 0 0;font-size:12px">${esc(c.job_title || c.subject)}</div>
      </button>`).join('')
    : '<p class="sub" style="padding:8px">No conversations yet. Start one from an application.</p>';

  if (S.activeConvId && convs.some((c) => c.id == S.activeConvId)) {
    const active = convs.find((c) => c.id == S.activeConvId);
    $('#convHeader').textContent = `${active.subject} · ${active.candidate_name || active.company_name}`;
    const msgs = await api(`/conversations/${S.activeConvId}/messages`);
    $('#msgThread').innerHTML = msgs.length
      ? msgs.map((m) => `
        <div class="msg-bubble ${m.sender_id === S.user.id ? 'mine' : ''}">
          <small class="sub" style="margin:0">${esc(m.sender_name)}</small>
          <div>${esc(m.body)}</div>
        </div>`).join('')
      : '<p class="sub">Say hello to start the thread.</p>';
    $('#fSendMsg').hidden = false;
  } else {
    $('#convHeader').textContent = 'Select a conversation';
    $('#msgThread').innerHTML = '';
    $('#fSendMsg').hidden = true;
  }
  open('#dMessages');
}

async function openMessageForApp(appId) {
  const conv = await api('/conversations', { method: 'POST', body: { applicationId: Number(appId) } });
  await openMessages(conv.id);
}

$('#msgBtn').onclick = () => openMessages();
$('#fSendMsg').onsubmit = async (e) => {
  e.preventDefault();
  if (!S.activeConvId) return;
  await api(`/conversations/${S.activeConvId}/messages`, { method: 'POST', body: { body: $('#msgInput').value } });
  $('#msgInput').value = '';
  await openMessages(S.activeConvId);
};

/* ---------- Post / Edit Job, Onboard Company, Apply, Report ---------- */
function openPostDialog(jobToEdit = null) {
  if (!S.user) {
    openAuth('login');
    return toast('Log in as a Company Admin or Recruiter to post jobs');
  }
  if (!['company_admin', 'recruiter'].includes(S.user.role)) {
    if (S.user.role === 'candidate') {
      open('#dCompanyOnboard');
      return toast('Onboard a company first to post jobs');
    }
    return toast('Only Company Admin or Recruiter accounts can manage job listings');
  }

  $('#pErr').textContent = '';
  if (jobToEdit) {
    $('#postDialogTitle').textContent = 'Edit Job';
    $('#pEditId').value = jobToEdit.id;
    $('#pTitle').value = jobToEdit.title || '';
    $('#pLoc').value = jobToEdit.location || '';
    $('#pCat').value = jobToEdit.category || S.categories[0];
    $('#pType').value = jobToEdit.employment_type || jobToEdit.type || 'Full-time';
    $('#pMode').value = jobToEdit.workplace_mode || 'On-site';
    $('#pExp').value = jobToEdit.experience_level || 'Mid';
    $('#pSalMin').value = jobToEdit.salary_min || jobToEdit.pay || 0;
    $('#pSalMax').value = jobToEdit.salary_max || jobToEdit.pay || 0;
    $('#pDeadline').value = jobToEdit.deadline ? new Date(jobToEdit.deadline).toISOString().slice(0, 10) : new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    $('#pSkills').value = (jobToEdit.skills || []).join(', ');
    $('#pDesc').value = jobToEdit.description || '';
    $('#pReqs').value = (jobToEdit.requirements || []).join('\n');
  } else {
    $('#postDialogTitle').textContent = 'Post a Job';
    $('#pEditId').value = '';
    $('#fPost').reset();
    $('#pDeadline').value = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  }
  open('#dPost');
}

async function submitJobForm(publish = true) {
  $('#pErr').textContent = '';
  const editId = $('#pEditId').value;
  const body = {
    title: $('#pTitle').value,
    location: $('#pLoc').value,
    category: $('#pCat').value,
    employmentType: $('#pType').value,
    workplaceMode: $('#pMode').value,
    experienceLevel: $('#pExp').value,
    salaryMin: Number($('#pSalMin').value),
    salaryMax: Number($('#pSalMax').value),
    deadline: $('#pDeadline').value,
    skills: $('#pSkills').value,
    description: $('#pDesc').value,
    requirements: $('#pReqs').value,
    publish,
  };
  try {
    if (editId) {
      await api(`/jobs/${editId}`, { method: 'PUT', body });
      toast('Job updated');
    } else {
      await api('/jobs', { method: 'POST', body });
      toast(publish ? 'Job published!' : 'Job saved as draft');
    }
    close('#dPost');
    await Promise.all([loadJobs(), loadStats()]);
    if (location.hash === '#dashboard') await renderWorkspace(wsContext());
  } catch (err) {
    $('#pErr').textContent = err.message;
  }
}

$('#postBtn').onclick = () => openPostDialog();
$('#postBtn2').onclick = () => openPostDialog();
$('#browseCosBtn').onclick = () => { location.hash = 'companies'; };
$('#onboardCoBtn').onclick = () => {
  if (!S.user) { openAuth('login'); return toast('Log in as a Candidate first to submit company onboarding'); }
  open('#dCompanyOnboard');
};
$('#pSaveDraft').onclick = () => submitJobForm(false);
$('#fPost').onsubmit = (e) => { e.preventDefault(); submitJobForm(true); };

$('#fCompanyOnboard').onsubmit = async (e) => {
  e.preventDefault();
  $('#coErr').textContent = '';
  try {
    await api('/companies', {
      method: 'POST',
      body: {
        name: $('#coName').value,
        industry: $('#coInd').value,
        location: $('#coLoc').value,
        size: $('#coSize').value,
        website: $('#coWeb').value,
        description: $('#coDesc').value,
        benefits: $('#coBenefits').value.split(',').map((s) => s.trim()).filter(Boolean),
      },
    });
    close('#dCompanyOnboard');
    e.target.reset();
    toast('Company submitted for Platform Super Admin verification!');
    if (location.hash === '#dashboard') await renderWorkspace(wsContext());
  } catch (err) {
    $('#coErr').textContent = err.message;
  }
};

async function openApply(id) {
  if (!S.user) { openAuth('login'); return toast('Log in as a Candidate to apply'); }
  if (S.user.role !== 'candidate') return toast('Only Candidate accounts can apply to jobs');
  let j = S.jobs.find((x) => x.id == id);
  if (!j) j = await api(`/jobs/${id}`);
  if (j.applied) return toast('You already applied to this job');

  S.applyId = id;
  $('#apTitle').textContent = 'Apply: ' + j.title;
  $('#apDesc').textContent = `${j.company} · ${j.location}`;
  $('#apName').value = S.user.name;
  $('#apEmail').value = S.user.email;
  $('#apNote').value = '';
  $('#apErr').textContent = '';

  const resList = await api('/candidate/resumes').catch(() => []);
  $('#apResume').innerHTML = resList.length
    ? resList.map((r) => `<option value="${r.id}" ${r.isDefault ? 'selected' : ''}>${esc(r.file_name)}${r.isDefault ? ' (Default)' : ''}</option>`).join('') + '<option value="">Apply without resume</option>'
    : '<option value="">No uploaded resume (upload in Candidate Dashboard)</option>';
  open('#dApply');
}

$('#fApply').onsubmit = async (e) => {
  e.preventDefault();
  $('#apErr').textContent = '';
  try {
    await api(`/jobs/${S.applyId}/applications`, {
      method: 'POST',
      body: {
        name: $('#apName').value,
        email: $('#apEmail').value,
        resumeId: $('#apResume').value ? Number($('#apResume').value) : null,
        coverLetter: $('#apNote').value,
      },
    });
    close('#dApply');
    await Promise.all([loadJobs(false), loadStats(), loadRecommended()]);
    if (location.hash.startsWith('#job/')) await loadJobDetail(S.applyId);
    toast('Application submitted!');
  } catch (err) {
    $('#apErr').textContent = err.message;
  }
};

$('#fReport').onsubmit = async (e) => {
  e.preventDefault();
  $('#repErr').textContent = '';
  try {
    await api(`/jobs/${$('#repJobId').value}/report`, {
      method: 'POST',
      body: { reason: $('#repReason').value, details: $('#repDetails').value },
    });
    close('#dReport');
    e.target.reset();
    toast('Job report submitted for moderation');
  } catch (err) {
    $('#repErr').textContent = err.message;
  }
};

/* ---------- Global Click Delegation & Filter Listeners ---------- */
document.addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.close !== undefined) fx.closeDialog(t.closest('dialog'));
    if (t.dataset.nav) {
      e.preventDefault();
      location.hash = t.dataset.nav;
    }
    if (t.dataset.c !== undefined) {
      S.cat = t.dataset.c;
      S.page = 1;
      renderCats();
      await loadJobs();
      location.hash = 'jobs';
    }
    if (t.dataset.clearKey) {
      const k = t.dataset.clearKey;
      if (k === 'search') $('#q').value = '';
      if (k === 'location') $('#loc').value = '';
      if (k === 'category') { S.cat = ''; renderCats(); }
      if (k === 'employmentType') $('#type').value = '';
      if (k === 'workplaceMode') $('#mode').value = '';
      if (k === 'experienceLevel') $('#exp').value = '';
      if (k === 'salaryMin') $('#salMin').value = '';
      if (k === 'datePosted') $('#datePosted').value = '';
      S.page = 1;
      await loadJobs();
    }
    if (t.dataset.openJob) {
      location.hash = `job/${t.dataset.openJob}`;
    }
    if (t.dataset.apply) openApply(t.dataset.apply);
    if (t.dataset.save) {
      if (!S.user) { openAuth('login'); return toast('Log in to save jobs'); }
      await api(`/jobs/${t.dataset.save}/save`, { method: 'POST' });
      await loadJobs(false);
      if (location.hash.startsWith('#job/')) await loadJobDetail(t.dataset.save);
    }
    if (t.dataset.dismissRec) {
      await api(`/jobs/${t.dataset.dismissRec}/dismiss-recommendation`, { method: 'POST' });
      await loadRecommended();
    }
    if (t.dataset.reportJob) {
      if (!S.user) { openAuth('login'); return toast('Log in to report a job'); }
      $('#repJobId').value = t.dataset.reportJob;
      $('#repErr').textContent = '';
      open('#dReport');
    }
    if (t.dataset.readNotif) {
      await api(`/notifications/${t.dataset.readNotif}/read`, { method: 'PATCH' });
      await openNotifications();
    }
    if (t.dataset.delNotif) {
      await api(`/notifications/${t.dataset.delNotif}`, { method: 'DELETE' });
      await openNotifications();
    }
    if (t.closest('[data-sel-conv]')) {
      const btn = t.closest('[data-sel-conv]');
      await openMessages(Number(btn.dataset.selConv));
    }
    if (t.dataset.quickLogin) {
      const d = await api('/auth/login', { method: 'POST', body: { email: t.dataset.quickLogin, password: 'Rozgaar@123' } });
      setTokens(d.accessToken || d.token, d.refreshToken);
      S.user = d.user;
      S.wsTab = null;
      authUI();
      await Promise.all([loadJobs(false), loadRecommended()]);
      toast('Logged in as ' + S.user.name);
      location.hash = 'dashboard';
    }
  } catch (err) {
    toast(err.message);
  }
});

$('#go').onclick = async () => { S.page = 1; await loadJobs(); location.hash = 'jobs'; };
['q', 'loc'].forEach((i) => $('#' + i).addEventListener('keydown', (e) => e.key === 'Enter' && $('#go').click()));
['type', 'mode', 'exp', 'datePosted', 'sort'].forEach((i) => ($('#' + i).onchange = () => { S.page = 1; loadJobs(); }));
$('#salMin').addEventListener('change', () => { S.page = 1; loadJobs(); });
$('#onlySaved').onclick = () => { S.onlySaved = !S.onlySaved; renderJobs(true, S.jobs.length); };
$('#clearFilters').onclick = () => {
  $('#q').value = '';
  $('#loc').value = '';
  $('#type').value = '';
  $('#mode').value = '';
  $('#exp').value = '';
  $('#salMin').value = '';
  $('#datePosted').value = '';
  S.cat = '';
  S.onlySaved = false;
  S.page = 1;
  renderCats();
  loadJobs();
};
$('#saveAlertBtn').onclick = async () => {
  if (!S.user || S.user.role !== 'candidate') return toast('Log in as Candidate to save alerts');
  const f = getActiveFilters();
  try {
    await api('/job-alerts', {
      method: 'POST',
      body: {
        name: f.search || f.category || f.location || 'Custom Search Alert',
        keywords: f.search,
        location: f.location,
        category: f.category,
        employmentType: f.employmentType,
        workplaceMode: f.workplaceMode,
        experienceLevel: f.experienceLevel,
        salaryMin: Number(f.salaryMin) || 0,
      },
    });
    toast('Job alert saved! Check Candidate Dashboard -> Saved & Alerts.');
  } catch (err) {
    toast(err.message);
  }
};
$('#coSearch').addEventListener('input', () => loadCompanies());
$('#coIndustry').addEventListener('change', () => loadCompanies());

/* ---------- Start ---------- */
(async function start() {
  await loadCategories();
  await fetchMe();
  authUI();
  fx.heroIntro();
  fx.scrollReveals();
  await Promise.all([loadJobs(), loadStats(), loadRecommended()]);
  await route();
})();

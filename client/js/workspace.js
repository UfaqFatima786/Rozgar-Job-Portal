import { api, apiUrl, getToken, uploadFileWithAuth } from './api.js';
import * as fx from './animations.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (t) => {
  if (!t) return '—';
  const d = Math.floor((Date.now() - t) / 864e5);
  return d < 1 ? 'Today' : d === 1 ? '1 day ago' : d + ' days ago';
};
const fmtDate = (t) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const chartColors = ['#e11d48', '#f97316', '#ec4899', '#fb7185', '#fb923c', '#f43f5e', '#f472b6'];

const PIPELINE_STAGES = ['Applied', 'Under Review', 'Shortlisted', 'Interview', 'Assessment', 'Offered', 'Hired', 'Rejected'];

function bars(items) {
  if (!items || !items.length) return '<p class="sub">No data yet.</p>';
  const max = Math.max(1, ...items.map((i) => i.count));
  return items
    .map(
      (item, idx) => `<div class="chart-bar-row"><span>${esc(item.label || item.stage)}</span>
      <div class="chart-track"><i style="width:${(item.count / max) * 100}%;--bar-color:${chartColors[idx % chartColors.length]}"></i></div>
      <b>${item.count}</b></div>`
    )
    .join('');
}

function donut(items) {
  const total = (items || []).reduce((sum, i) => sum + i.count, 0);
  if (!total) return '<p class="sub">No data yet.</p>';
  let current = 0;
  const stops = items
    .map((item, idx) => {
      const start = (current / total) * 100;
      current += item.count;
      const end = (current / total) * 100;
      return `${chartColors[idx % chartColors.length]} ${start}% ${end}%`;
    })
    .join(',');
  return `<div class="donut-wrap">
    <div class="donut" style="--donut:conic-gradient(${stops})"><span>${total}</span></div>
    <div class="donut-legend">${items
      .map(
        (item, idx) =>
          `<span><i style="--legend-color:${chartColors[idx % chartColors.length]}"></i>${esc(item.label)}<b>${item.count}</b></span>`
      )
      .join('')}</div>
  </div>`;
}

export async function renderWorkspace(ctx) {
  const { user, toast, openPost, openOnboard, openMessageForApp, refreshApp } = ctx;
  const container = document.getElementById('viewWorkspace');
  if (!user) {
    container.innerHTML = '<div class="empty"><h2>Log in required</h2><p class="sub">Log in to access your role workspace.</p></div>';
    return;
  }

  const tabsByRole = {
    candidate: [
      ['overview', 'Overview'],
      ['profile', 'Profile Builder'],
      ['resumes', 'Resumes'],
      ['applications', 'Applications'],
      ['alerts', 'Saved & Alerts'],
      ['interviews', 'Interviews'],
      ['account', 'Account & Privacy'],
    ],
    company_admin: [
      ['overview', 'Company Overview'],
      ['jobs', 'Company Jobs'],
      ['pipeline', 'Applicants Pipeline'],
      ['interviews', 'Interviews'],
      ['staff', 'Staff & Roles'],
      ['company', 'Company Profile'],
      ['reports', 'Reports & Export'],
      ['account', 'Account'],
    ],
    recruiter: [
      ['overview', 'Recruiter Overview'],
      ['jobs', 'Manage Jobs'],
      ['pipeline', 'Applicants Pipeline'],
      ['interviews', 'Interviews'],
      ['reports', 'Hiring Reports'],
      ['account', 'Account'],
    ],
    hiring_manager: [
      ['overview', 'Hiring Overview'],
      ['decisions', 'Decision Queue & Compare'],
      ['pipeline', 'All Applicants'],
      ['interviews', 'Interviews'],
      ['account', 'Account'],
    ],
    interviewer: [
      ['overview', 'My Interviews'],
      ['feedback', 'Submitted Feedback'],
      ['account', 'Account'],
    ],
    super_admin: [
      ['overview', 'Platform Overview'],
      ['companies', 'Company Verification'],
      ['moderation', 'Job Moderation & Reports'],
      ['users', 'Users'],
      ['settings', 'Categories & Settings'],
      ['audit', 'Audit Logs'],
      ['account', 'Account'],
    ],
  };

  const tabs = tabsByRole[user.role] || tabsByRole.candidate;
  if (!ctx.wsTab || !tabs.some(([id]) => id === ctx.wsTab)) {
    ctx.wsTab = tabs[0][0];
  }

  const roleLabel = user.role.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
  const headerHtml = `
    <div class="ws-header">
      <div>
        <h2>${esc(roleLabel)} Workspace</h2>
        <p class="sub" style="margin:4px 0 0">${esc(user.name)} · ${esc(user.email)}${user.companyName ? ` · <strong>${esc(user.companyName)}</strong>` : ''}</p>
      </div>
      <div class="acts">
        <button class="btn sm" data-nav="home">← Browse Jobs</button>
        ${['company_admin', 'recruiter'].includes(user.role) ? '<button class="btn sm pri" id="wsNewJobBtn">+ Post Job</button>' : ''}
        ${user.role === 'candidate' ? '<button class="btn sm" id="wsOnboardCoBtn">Onboard a Company</button>' : ''}
      </div>
    </div>
    <div class="ws-tabs">${tabs.map(([id, label]) => `<button class="ws-tab ${ctx.wsTab === id ? 'active' : ''}" data-wst="${id}">${label}</button>`).join('')}</div>
    <div id="wsBody"><div class="ws-card">Loading workspace...</div></div>
  `;
  container.innerHTML = headerHtml;

  const newJobBtn = document.getElementById('wsNewJobBtn');
  if (newJobBtn) newJobBtn.onclick = () => openPost();
  const onboardBtn = document.getElementById('wsOnboardCoBtn');
  if (onboardBtn) onboardBtn.onclick = () => openOnboard();

  container.querySelectorAll('[data-wst]').forEach((btn) => {
    btn.onclick = () => {
      ctx.wsTab = btn.dataset.wst;
      renderWorkspace(ctx);
    };
  });

  const body = document.getElementById('wsBody');
  try {
    if (ctx.wsTab === 'account') {
      await renderAccountTab(body, ctx);
    } else if (user.role === 'candidate') {
      await renderCandidateTab(body, ctx);
    } else if (user.role === 'super_admin') {
      await renderSuperAdminTab(body, ctx);
    } else if (user.role === 'interviewer') {
      await renderInterviewerTab(body, ctx);
    } else {
      await renderCompanyTeamTab(body, ctx);
    }
  } catch (err) {
    body.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

/* ==================== ACCOUNT & PRIVACY TAB ==================== */
async function renderAccountTab(body, ctx) {
  const me = await api('/auth/me');
  const u = me.user;
  const owned = me.ownedCompanies || [];

  body.innerHTML = `
    <div class="ws-card">
      <h3>Account &amp; Profile Settings</h3>
      <form id="wsAccountForm">
        <div class="form-grid">
          <div><label>Full name</label><input id="accName" value="${esc(u.name)}" required></div>
          <div><label>Phone</label><input id="accPhone" value="${esc(u.phone || '')}" placeholder="+92-300-0000000"></div>
          <div><label>Current password (to change)</label><input id="accCurPass" type="password"></div>
          <div><label>New password</label><input id="accNewPass" type="password" placeholder="Min 8 chars, letters + numbers"></div>
        </div>
        <div class="form-grid" style="margin-top:8px">
          <label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="accNotifInApp" style="width:auto" ${u.notificationPrefs?.inApp !== false ? 'checked' : ''}> In-app notifications</label>
          <label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="accNotifAlerts" style="width:auto" ${u.notificationPrefs?.jobAlerts !== false ? 'checked' : ''}> Job alert notifications</label>
        </div>
        <div class="row"><button class="btn pri" type="submit">Save Account Settings</button></div>
      </form>
    </div>
    ${owned.length ? `<div class="ws-card"><h3>My Company Onboarding Requests</h3><div class="stack-list">${owned.map((c) => `
      <div class="item-row">
        <div><strong>${esc(c.name)}</strong><div class="sub" style="margin:2px 0 0">Submitted ${ago(c.created_at)}${c.verification_reason ? ' · ' + esc(c.verification_reason) : ''}</div></div>
        <span class="tag ${c.verification_status === 'verified' ? 'verified' : c.verification_status === 'pending' ? 'warn' : 'danger'}">${esc(c.verification_status)}</span>
      </div>`).join('')}</div></div>` : ''}
  `;

  document.getElementById('wsAccountForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const payload = {
        name: document.getElementById('accName').value,
        phone: document.getElementById('accPhone').value,
        notificationPrefs: {
          inApp: document.getElementById('accNotifInApp').checked,
          jobAlerts: document.getElementById('accNotifAlerts').checked,
        },
      };
      const newPassword = document.getElementById('accNewPass').value;
      if (newPassword) {
        payload.newPassword = newPassword;
        payload.currentPassword = document.getElementById('accCurPass').value;
      }
      await api(`/users/${u.id}`, { method: 'PATCH', body: payload });
      ctx.toast('Account settings saved');
      await ctx.refreshApp();
    } catch (err) {
      ctx.toast(err.message);
    }
  };
}

/* ==================== CANDIDATE TABS ==================== */
async function renderCandidateTab(body, ctx) {
  const tab = ctx.wsTab;

  if (tab === 'overview') {
    const [dash, prof] = await Promise.all([api('/dashboard/candidate'), api('/candidate/profile')]);
    body.innerHTML = `
      <div class="admin-stats">
        <article class="stat-card stat-pink"><span>Applications</span><b>${dash.totals.applications}</b><small>Submitted roles</small></article>
        <article class="stat-card stat-orange"><span>Saved Jobs</span><b>${dash.totals.savedJobs}</b><small>Bookmarked listings</small></article>
        <article class="stat-card stat-violet"><span>Active Alerts</span><b>${dash.totals.activeAlerts}</b><small>Matching searches</small></article>
        <article class="stat-card stat-cyan"><span>Interviews</span><b>${dash.totals.upcomingInterviews}</b><small>Upcoming schedule</small></article>
      </div>
      <div class="ws-card">
        <div class="sec-head" style="margin-bottom:4px">
          <h3>Profile Completion: ${prof.completion}%</h3>
          <button class="btn sm" id="goProfBtn">Edit Profile</button>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${prof.completion}%"></div></div>
        <p class="sub" style="margin:6px 0 0">${prof.headline ? esc(prof.headline) : 'Add your headline, skills, education, experience, and resume to stand out.'}</p>
      </div>
      <div class="ws-card">
        <h3>Recent Applications</h3>
        ${dash.applications.length ? `<div class="stack-list">${dash.applications.slice(0, 5).map((a) => `
          <div class="item-row">
            <div><strong>${esc(a.title)}</strong> · ${esc(a.company)}<div class="sub" style="margin:2px 0 0">${esc(a.location)} · Applied ${ago(a.created_at)}</div></div>
            <div class="acts"><span class="tag">${esc(a.status)}</span><button class="btn xs" data-app-detail="${a.id}">Timeline</button></div>
          </div>`).join('')}</div>` : '<p class="sub">No applications yet. Search jobs on the home page to apply.</p>'}
      </div>
    `;
    document.getElementById('goProfBtn').onclick = () => { ctx.wsTab = 'profile'; renderWorkspace(ctx); };
    bindApplicationDetailButtons(body, ctx);
    return;
  }

  if (tab === 'profile') {
    const p = await api('/candidate/profile');
    const eduText = (p.education || []).map((e) => `${e.degree || ''} | ${e.institution || ''} | ${e.year || ''}`).join('\n');
    const expText = (p.experience || []).map((e) => `${e.title || ''} | ${e.company || ''} | ${e.period || ''} | ${e.summary || ''}`).join('\n');
    const certText = (p.certifications || []).map((c) => `${c.name || ''} | ${c.issuer || ''} | ${c.year || ''}`).join('\n');
    const portText = (p.portfolioLinks || []).map((l) => `${l.label || ''} | ${l.url || ''}`).join('\n');

    body.innerHTML = `
      <div class="ws-card">
        <h3>Candidate Profile &amp; Resume Builder (${p.completion}% complete)</h3>
        <form id="candProfForm">
          <div class="form-grid">
            <div><label>Headline</label><input id="cpHeadline" value="${esc(p.headline)}" placeholder="Frontend Developer | React & Node.js"></div>
            <div><label>Profile Visibility</label>
              <select id="cpVis">
                <option value="public" ${p.visibility === 'public' ? 'selected' : ''}>Public</option>
                <option value="recruiters_only" ${p.visibility === 'recruiters_only' ? 'selected' : ''}>Recruiters Only</option>
                <option value="private" ${p.visibility === 'private' ? 'selected' : ''}>Private</option>
              </select>
            </div>
            <div><label>Preferred City</label><input id="cpPrefLoc" value="${esc(p.preferences?.preferredLocation || '')}" placeholder="Karachi"></div>
            <div><label>Expected Salary (PKR/mo)</label><input id="cpPrefSal" type="number" min="0" value="${Number(p.preferences?.expectedSalary || 0)}"></div>
            <div><label>Preferred Type</label>
              <select id="cpPrefType">
                ${['Full-time', 'Part-time', 'Contract', 'Internship'].map((t) => `<option ${p.preferences?.preferredType === t ? 'selected' : ''}>${t}</option>`).join('')}
              </select>
            </div>
            <div><label>Preferred Mode</label>
              <select id="cpPrefMode">
                ${['Any', 'On-site', 'Hybrid', 'Remote'].map((m) => `<option ${p.preferences?.workplaceMode === m ? 'selected' : ''}>${m}</option>`).join('')}
              </select>
            </div>
          </div>
          <label>Skills (comma separated)</label><input id="cpSkills" value="${esc((p.skills || []).join(', '))}" placeholder="React, JavaScript, Node.js, SQL">
          <label>Professional Summary</label><textarea id="cpSummary" rows="3">${esc(p.summary)}</textarea>
          <label>Education (one per line: Degree | Institution | Year)</label><textarea id="cpEdu" rows="2">${esc(eduText)}</textarea>
          <label>Experience (one per line: Role | Company | Period | Summary)</label><textarea id="cpExp" rows="3">${esc(expText)}</textarea>
          <label>Certifications (one per line: Name | Issuer | Year)</label><textarea id="cpCert" rows="2">${esc(certText)}</textarea>
          <label>Portfolio Links (one per line: Label | URL)</label><textarea id="cpPort" rows="2">${esc(portText)}</textarea>
          <div class="row"><button class="btn pri" type="submit">Save Candidate Profile</button></div>
        </form>
      </div>
    `;

    document.getElementById('candProfForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const splitLines = (id, mapper) =>
          document.getElementById(id).value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => mapper(l.split('|').map((x) => x.trim())));
        await api('/candidate/profile', {
          method: 'PUT',
          body: {
            headline: document.getElementById('cpHeadline').value,
            visibility: document.getElementById('cpVis').value,
            summary: document.getElementById('cpSummary').value,
            skills: document.getElementById('cpSkills').value.split(',').map((s) => s.trim()).filter(Boolean),
            preferences: {
              preferredLocation: document.getElementById('cpPrefLoc').value.trim(),
              expectedSalary: Number(document.getElementById('cpPrefSal').value) || 0,
              preferredType: document.getElementById('cpPrefType').value,
              workplaceMode: document.getElementById('cpPrefMode').value,
            },
            education: splitLines('cpEdu', ([degree, institution, year]) => ({ degree: degree || '', institution: institution || '', year: year || '' })),
            experience: splitLines('cpExp', ([title, company, period, summary]) => ({ title: title || '', company: company || '', period: period || '', summary: summary || '' })),
            certifications: splitLines('cpCert', ([name, issuer, year]) => ({ name: name || '', issuer: issuer || '', year: year || '' })),
            portfolioLinks: splitLines('cpPort', ([label, url]) => ({ label: label || 'Link', url: url || '' })),
          },
        });
        ctx.toast('Candidate profile updated');
        renderWorkspace(ctx);
      } catch (err) {
        ctx.toast(err.message);
      }
    };
    return;
  }

  if (tab === 'resumes') {
    const resumes = await api('/candidate/resumes');
    body.innerHTML = `
      <div class="ws-card">
        <h3>Upload Resume (PDF, DOC, DOCX, TXT · max 5MB)</h3>
        <form id="resUploadForm" class="bar" style="margin-bottom:0">
          <input type="file" id="resFile" accept=".pdf,.doc,.docx,.txt" required style="flex:1">
          <button class="btn pri" type="submit" id="resUploadBtn">Upload Resume</button>
        </form>
        <div id="extractedBox" class="token-hint" hidden></div>
      </div>
      <div class="ws-card">
        <h3>My Resumes (${resumes.length})</h3>
        ${resumes.length ? `<div class="stack-list">${resumes.map((r) => `
          <div class="item-row">
            <div>
              <strong>${esc(r.file_name)}</strong> ${r.isDefault ? '<span class="tag verified">Default</span>' : ''}
              <div class="sub" style="margin:2px 0 0">${Math.round((r.size || 0) / 1024)} KB · Uploaded ${ago(r.uploaded_at)}</div>
              ${r.extractedSkills?.length ? `<div class="meta">${r.extractedSkills.map((s) => `<span class="tag">${esc(s)}</span>`).join('')}</div>` : ''}
            </div>
            <div class="acts">
              ${!r.isDefault ? `<button class="btn xs" data-def-res="${r.id}">Set Default</button>` : ''}
              <button class="btn xs" data-dl-res="${r.id}">Download</button>
              <button class="btn xs danger" data-del-res="${r.id}">Delete</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No resumes uploaded yet.</p>'}
      </div>
    `;

    document.getElementById('resUploadForm').onsubmit = async (e) => {
      e.preventDefault();
      const file = document.getElementById('resFile').files[0];
      if (!file) return;
      const btn = document.getElementById('resUploadBtn');
      btn.disabled = true;
      btn.textContent = 'Uploading...';
      try {
        const up = await uploadFileWithAuth(file);
        const saved = await api('/resumes', {
          method: 'POST',
          body: {
            url: up.url,
            fileId: up.fileId,
            fileName: up.fileName,
            mimeType: up.mimeType,
            size: up.size,
            extractedText: up.extractedText || '',
            extractedSkills: up.extractedSkills || [],
          },
        });
        ctx.toast('Resume uploaded');
        if (saved.extractedSkills && saved.extractedSkills.length) {
          const box = document.getElementById('extractedBox');
          box.hidden = false;
          box.innerHTML = `Detected skills from resume: <strong>${esc(saved.extractedSkills.join(', '))}</strong> <button class="btn xs pri" id="addExtSkillsBtn" style="margin-left:8px">Add to my profile</button>`;
          document.getElementById('addExtSkillsBtn').onclick = async () => {
            const prof = await api('/candidate/profile');
            const merged = Array.from(new Set([...(prof.skills || []), ...saved.extractedSkills]));
            await api('/candidate/profile', { method: 'PUT', body: { skills: merged } });
            ctx.toast('Skills merged into your profile');
            renderWorkspace(ctx);
          };
        } else {
          renderWorkspace(ctx);
        }
      } catch (err) {
        ctx.toast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Upload Resume';
      }
    };

    body.querySelectorAll('[data-def-res]').forEach((b) => {
      b.onclick = async () => {
        await api(`/resumes/${b.dataset.defRes}/default`, { method: 'PATCH' });
        ctx.toast('Default resume updated');
        renderWorkspace(ctx);
      };
    });
    body.querySelectorAll('[data-dl-res]').forEach((b) => {
      b.onclick = async () => {
        const res = await fetch(apiUrl(`/resumes/${b.dataset.dlRes}/download`), {
          headers: { Authorization: 'Bearer ' + getToken() },
        });
        if (!res.ok) return ctx.toast('Unable to download resume');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `resume-${b.dataset.dlRes}`;
        a.click();
        URL.revokeObjectURL(url);
      };
    });
    body.querySelectorAll('[data-del-res]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Delete this resume?')) return;
        await api(`/resumes/${b.dataset.delRes}`, { method: 'DELETE' });
        ctx.toast('Resume deleted');
        renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'applications') {
    const apps = await api('/candidate/applications');
    body.innerHTML = `
      <div class="ws-card">
        <h3>My Applications (${apps.length})</h3>
        ${apps.length ? `<div class="stack-list">${apps.map((a) => `
          <div class="item-row">
            <div>
              <strong>${esc(a.job_title)}</strong> · ${esc(a.company)}
              <div class="sub" style="margin:2px 0 0">${esc(a.location)} · ${esc(a.workplace_mode)} · Applied ${ago(a.created_at)}</div>
            </div>
            <div class="acts">
              <span class="tag ${a.status === 'Hired' || a.status === 'Offered' ? 'verified' : a.status === 'Rejected' || a.status === 'Withdrawn' ? 'danger' : ''}">${esc(a.status)}</span>
              <button class="btn xs" data-app-detail="${a.id}">Timeline</button>
              <button class="btn xs" data-msg-app="${a.id}">Message</button>
              ${!['Hired', 'Rejected', 'Withdrawn'].includes(a.status) ? `<button class="btn xs danger" data-withdraw="${a.id}">Withdraw</button>` : ''}
            </div>
          </div>`).join('')}</div>` : '<p class="sub">You have not applied to any jobs yet.</p>'}
      </div>
    `;
    bindApplicationDetailButtons(body, ctx);
    body.querySelectorAll('[data-msg-app]').forEach((b) => {
      b.onclick = () => ctx.openMessageForApp(b.dataset.msgApp);
    });
    body.querySelectorAll('[data-withdraw]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Withdraw this application?')) return;
        await api(`/applications/${b.dataset.withdraw}/withdraw`, { method: 'POST', body: { reason: 'Withdrawn by candidate from dashboard.' } });
        ctx.toast('Application withdrawn');
        renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'alerts') {
    const [saved, alerts] = await Promise.all([api('/candidate/saved-jobs'), api('/job-alerts')]);
    body.innerHTML = `
      <div class="ws-card">
        <h3>Create Job Alert</h3>
        <form id="alertCreateForm" class="form-grid">
          <div><label>Alert name</label><input id="alName" required placeholder="Frontend in Karachi"></div>
          <div><label>Keywords</label><input id="alKeywords" placeholder="React, Frontend"></div>
          <div><label>Location</label><input id="alLoc" placeholder="Karachi"></div>
          <div><label>Frequency</label><select id="alFreq"><option value="instant">Instant</option><option value="daily">Daily</option><option value="weekly">Weekly</option></select></div>
          <div class="row" style="grid-column:1/-1"><button class="btn pri" type="submit">Create Alert</button></div>
        </form>
      </div>
      <div class="ws-card">
        <h3>My Job Alerts (${alerts.length})</h3>
        ${alerts.length ? `<div class="stack-list">${alerts.map((al) => `
          <div class="item-row">
            <div><strong>${esc(al.name)}</strong><div class="sub" style="margin:2px 0 0">${esc(al.keywords || 'Any keyword')} · ${esc(al.location || 'Any city')} · ${esc(al.frequency)}</div></div>
            <div class="acts">
              <button class="btn xs" data-toggle-al="${al.id}" data-active="${al.isActive ? 1 : 0}">${al.isActive ? 'Active' : 'Paused'}</button>
              <button class="btn xs danger" data-del-al="${al.id}">Delete</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No alerts configured yet.</p>'}
      </div>
      <div class="ws-card">
        <h3>Saved Jobs (${saved.length})</h3>
        ${saved.length ? `<div class="stack-list">${saved.map((j) => `
          <div class="item-row">
            <div><strong>${esc(j.title)}</strong> · ${esc(j.company)}<div class="sub" style="margin:2px 0 0">${esc(j.location)} · PKR ${(j.salary_max || j.pay).toLocaleString()}/mo</div></div>
            <div class="acts">
              <button class="btn xs pri" data-open-job="${j.id}">View Job</button>
              <button class="btn xs" data-unsave-job="${j.id}">Remove</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No saved jobs yet.</p>'}
      </div>
    `;
    document.getElementById('alertCreateForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/job-alerts', {
          method: 'POST',
          body: {
            name: document.getElementById('alName').value,
            keywords: document.getElementById('alKeywords').value,
            location: document.getElementById('alLoc').value,
            frequency: document.getElementById('alFreq').value,
          },
        });
        ctx.toast('Job alert created');
        renderWorkspace(ctx);
      } catch (err) { ctx.toast(err.message); }
    };
    body.querySelectorAll('[data-toggle-al]').forEach((b) => {
      b.onclick = async () => {
        await api(`/job-alerts/${b.dataset.toggleAl}`, { method: 'PATCH', body: { isActive: b.dataset.active !== '1' } });
        renderWorkspace(ctx);
      };
    });
    body.querySelectorAll('[data-del-al]').forEach((b) => {
      b.onclick = async () => {
        await api(`/job-alerts/${b.dataset.delAl}`, { method: 'DELETE' });
        renderWorkspace(ctx);
      };
    });
    body.querySelectorAll('[data-open-job]').forEach((b) => {
      b.onclick = () => { location.hash = `job/${b.dataset.openJob}`; };
    });
    body.querySelectorAll('[data-unsave-job]').forEach((b) => {
      b.onclick = async () => {
        await api(`/jobs/${b.dataset.unsaveJob}/save`, { method: 'DELETE' });
        renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'interviews') {
    const ivs = await api('/interviews');
    body.innerHTML = `
      <div class="ws-card">
        <h3>Interview Invitations (${ivs.length})</h3>
        ${ivs.length ? `<div class="stack-list">${ivs.map((iv) => `
          <div class="item-row">
            <div>
              <strong>${esc(iv.job_title)}</strong> · ${esc(iv.company_name)}
              <div class="sub" style="margin:2px 0 0">${fmtDate(iv.scheduled_at)} (${esc(iv.timezone)}) · ${esc(iv.type)}</div>
              ${iv.meeting_url ? `<div class="sub" style="margin:2px 0 0">Link: <a href="${esc(iv.meeting_url)}" target="_blank" rel="noopener">${esc(iv.meeting_url)}</a></div>` : ''}
            </div>
            <div class="acts">
              <span class="tag ${iv.status === 'Cancelled' ? 'danger' : 'verified'}">${esc(iv.status)}</span>
              <button class="btn xs" data-ics="${iv.id}">Add to Calendar (.ics)</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No interviews scheduled yet.</p>'}
      </div>
    `;
    bindIcsButtons(body, ctx);
  }
}

/* ==================== COMPANY TEAM TABS (Company Admin, Recruiter, Hiring Manager) ==================== */
async function renderCompanyTeamTab(body, ctx) {
  const { user } = ctx;
  const tab = ctx.wsTab;

  if (tab === 'overview') {
    const endpoint = user.role === 'company_admin' ? '/dashboard/company' : user.role === 'hiring_manager' ? '/dashboard/hiring-manager' : '/dashboard/recruiter';
    const d = await api(endpoint);
    if (user.role === 'company_admin') {
      body.innerHTML = `
        <div class="admin-stats">
          <article class="stat-card stat-pink"><span>Company Jobs</span><b>${d.totals.jobs}</b><small>${d.totals.openJobs} open</small></article>
          <article class="stat-card stat-orange"><span>Applicants</span><b>${d.totals.applications}</b><small>${d.totals.hired} hired</small></article>
          <article class="stat-card stat-violet"><span>Interviews</span><b>${d.totals.interviews}</b><small>Scheduled/done</small></article>
          <article class="stat-card stat-cyan"><span>Team Staff</span><b>${d.totals.staff}</b><small>Active members</small></article>
        </div>
        <div class="chart-card"><h3>Applicants by Pipeline Stage</h3>${bars(d.pipelineByStage)}</div>
      `;
    } else if (user.role === 'hiring_manager') {
      body.innerHTML = `
        <div class="admin-stats">
          <article class="stat-card stat-pink"><span>Assigned Vacancies</span><b>${d.totals.vacancies}</b><small>Active company jobs</small></article>
          <article class="stat-card stat-orange"><span>Decision Queue</span><b>${d.totals.decisionQueue}</b><small>Awaiting review</small></article>
          <article class="stat-card stat-violet"><span>Offered</span><b>${d.totals.offered}</b><small>Pending acceptance</small></article>
        </div>
        <div class="ws-card"><h3>Recent Candidates for Decision</h3>
          ${d.decisionQueue.length ? `<div class="stack-list">${d.decisionQueue.slice(0, 6).map((c) => `
            <div class="item-row">
              <div><strong>${esc(c.name)}</strong> · ${esc(c.job_title)}<div class="sub" style="margin:2px 0 0">Avg Rating: ${c.avg_rating || 'N/A'} · ${esc(c.recommendations || 'No feedback yet')}</div></div>
              <span class="tag">${esc(c.status)}</span>
            </div>`).join('')}</div>` : '<p class="sub">No candidates in the decision queue.</p>'}
        </div>
      `;
    } else {
      body.innerHTML = `
        <div class="admin-stats">
          <article class="stat-card stat-pink"><span>Managed Jobs</span><b>${d.totals.jobs}</b><small>Company postings</small></article>
          <article class="stat-card stat-orange"><span>Pending Reviews</span><b>${d.totals.pendingReviews}</b><small>Active applicants</small></article>
          <article class="stat-card stat-violet"><span>Interviews</span><b>${d.totals.upcomingInterviews}</b><small>Upcoming</small></article>
        </div>
        <div class="ws-card"><h3>Applicants Needing Review</h3>
          ${d.pendingReviews.length ? `<div class="stack-list">${d.pendingReviews.slice(0, 8).map((a) => `
            <div class="item-row">
              <div><strong>${esc(a.name)}</strong> · ${esc(a.job_title)}<div class="sub" style="margin:2px 0 0">${esc(a.email)} · ${ago(a.created_at)}</div></div>
              <div class="acts"><span class="tag">${esc(a.status)}</span><button class="btn xs pri" data-app-staff="${a.id}">Review</button></div>
            </div>`).join('')}</div>` : '<p class="sub">No pending applicants.</p>'}
        </div>
      `;
      bindStaffAppDetailButtons(body, ctx);
    }
    return;
  }

  if (tab === 'jobs') {
    const res = await api('/jobs?scope=company&limit=50');
    const jobs = res.items || [];
    body.innerHTML = `
      <div class="ws-card">
        <div class="sec-head">
          <h3>Company Job Listings (${jobs.length})</h3>
          <button class="btn sm pri" id="tabNewJobBtn">+ Create Job</button>
        </div>
        ${jobs.length ? `<div class="stack-list">${jobs.map((j) => `
          <div class="item-row">
            <div>
              <strong>${esc(j.title)}</strong> <span class="tag ${j.status === 'published' ? 'verified' : j.status === 'draft' ? 'warn' : ''}">${esc(j.status)}</span>
              <div class="sub" style="margin:2px 0 0">${esc(j.location)} · ${esc(j.employment_type)} · ${esc(j.workplace_mode)} · ${j.applicants_count || 0} applicants · ${j.views_count || 0} views</div>
            </div>
            <div class="acts">
              <button class="btn xs" data-view-pipe="${j.id}">Applicants (${j.applicants_count || 0})</button>
              <button class="btn xs" data-edit-job="${j.id}">Edit</button>
              ${j.status !== 'published' ? `<button class="btn xs pri" data-pub-job="${j.id}">Publish</button>` : `<button class="btn xs" data-pause-job="${j.id}">Pause</button>`}
              <button class="btn xs danger" data-arch-job="${j.id}">Archive</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No company jobs yet.</p>'}
      </div>
    `;
    document.getElementById('tabNewJobBtn').onclick = () => ctx.openPost();
    body.querySelectorAll('[data-view-pipe]').forEach((b) => {
      b.onclick = () => { ctx.selectedJobId = Number(b.dataset.viewPipe); ctx.wsTab = 'pipeline'; renderWorkspace(ctx); };
    });
    body.querySelectorAll('[data-edit-job]').forEach((b) => {
      b.onclick = () => ctx.openPost(jobs.find((x) => x.id == b.dataset.editJob));
    });
    body.querySelectorAll('[data-pub-job]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`/jobs/${b.dataset.pubJob}/publish`, { method: 'PATCH' }); ctx.toast('Job published'); renderWorkspace(ctx); } catch (e) { ctx.toast(e.message); }
      };
    });
    body.querySelectorAll('[data-pause-job]').forEach((b) => {
      b.onclick = async () => {
        await api(`/jobs/${b.dataset.pauseJob}/status`, { method: 'PATCH', body: { status: 'paused' } });
        ctx.toast('Job paused'); renderWorkspace(ctx);
      };
    });
    body.querySelectorAll('[data-arch-job]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Archive this job? Existing applications will be preserved.')) return;
        await api(`/jobs/${b.dataset.archJob}`, { method: 'DELETE' });
        ctx.toast('Job archived'); renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'pipeline' || tab === 'decisions') {
    const res = await api('/jobs?scope=company&limit=50');
    const jobs = res.items || [];
    if (!jobs.length) {
      body.innerHTML = '<div class="empty">Create a job first to manage applicants.</div>';
      return;
    }
    const jobId = ctx.selectedJobId && jobs.some((j) => j.id === ctx.selectedJobId) ? ctx.selectedJobId : jobs[0].id;
    ctx.selectedJobId = jobId;
    const apps = await api(`/jobs/${jobId}/applications`);

    body.innerHTML = `
      <div class="ws-card">
        <div class="bar" style="margin-top:0">
          <select id="pipeJobSel" style="flex:1;min-width:220px">
            ${jobs.map((j) => `<option value="${j.id}" ${j.id === jobId ? 'selected' : ''}>${esc(j.title)} (${j.applicants_count || 0})</option>`).join('')}
          </select>
          <select id="pipeStatusFilter">
            <option value="">All stages</option>
            ${PIPELINE_STAGES.map((s) => `<option>${s}</option>`).join('')}
          </select>
        </div>
        <div id="pipeTableWrap" class="table-wrap"></div>
      </div>
      ${tab === 'decisions' && apps.length ? `<div class="ws-card"><h3>Side-by-Side Candidate Comparison</h3><div class="compare-grid">${apps.slice(0, 4).map((a) => `
        <div class="rec-card">
          <strong>${esc(a.name)}</strong>
          <span class="tag">${esc(a.status)}</span>
          <div class="sub" style="margin:0">${esc(a.candidate_headline || 'Candidate')}</div>
          <div class="meta">${(a.candidateSkills || []).slice(0, 5).map((s) => `<span class="tag">${esc(s)}</span>`).join('')}</div>
          <div class="acts">
            <button class="btn xs pri" data-app-staff="${a.id}">Review &amp; Decide</button>
          </div>
        </div>`).join('')}</div></div>` : ''}
    `;

    const drawTable = () => {
      const st = document.getElementById('pipeStatusFilter').value;
      const filtered = st ? apps.filter((a) => a.status === st) : apps;
      document.getElementById('pipeTableWrap').innerHTML = filtered.length ? `
        <table class="data-table">
          <thead><tr><th>Candidate</th><th>Stage</th><th>Skills</th><th>Applied</th><th>Actions</th></tr></thead>
          <tbody>${filtered.map((a) => `
            <tr>
              <td><strong>${esc(a.name)}</strong><div class="sub" style="margin:2px 0 0">${esc(a.email)}</div></td>
              <td><span class="tag">${esc(a.status)}</span></td>
              <td>${(a.candidateSkills || []).slice(0, 4).map((s) => `<span class="tag">${esc(s)}</span>`).join(' ') || '—'}</td>
              <td>${ago(a.created_at)}</td>
              <td class="acts">
                <button class="btn xs pri" data-app-staff="${a.id}">Open</button>
                <button class="btn xs" data-sched-iv="${a.id}">Interview</button>
                <button class="btn xs" data-msg-app="${a.id}">Message</button>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>` : '<p class="sub">No applicants match this stage filter.</p>';
      bindStaffAppDetailButtons(body, ctx);
      body.querySelectorAll('[data-msg-app]').forEach((b) => { b.onclick = () => ctx.openMessageForApp(b.dataset.msgApp); });
      body.querySelectorAll('[data-sched-iv]').forEach((b) => { b.onclick = () => openScheduleInterviewModal(b.dataset.schedIv, ctx); });
    };

    document.getElementById('pipeJobSel').onchange = (e) => { ctx.selectedJobId = Number(e.target.value); renderWorkspace(ctx); };
    document.getElementById('pipeStatusFilter').onchange = drawTable;
    drawTable();
    return;
  }

  if (tab === 'interviews') {
    const ivs = await api('/interviews');
    body.innerHTML = `
      <div class="ws-card">
        <h3>Company Interviews (${ivs.length})</h3>
        ${ivs.length ? `<div class="stack-list">${ivs.map((iv) => `
          <div class="item-row">
            <div>
              <strong>${esc(iv.candidate_name)}</strong> · ${esc(iv.job_title)}
              <div class="sub" style="margin:2px 0 0">${fmtDate(iv.scheduled_at)} (${esc(iv.timezone)}) · ${esc(iv.type)} · Panel: ${(iv.panelMembers || []).map((p) => esc(p.name)).join(', ') || 'Unassigned'}</div>
            </div>
            <div class="acts">
              <span class="tag ${iv.status === 'Cancelled' ? 'danger' : 'verified'}">${esc(iv.status)}</span>
              <button class="btn xs" data-view-fb="${iv.id}">Feedback (${iv.feedbackCount || 0})</button>
              <button class="btn xs" data-ics="${iv.id}">.ics</button>
              ${iv.status !== 'Cancelled' ? `<button class="btn xs danger" data-cancel-iv="${iv.id}">Cancel</button>` : ''}
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No interviews scheduled yet. Schedule one from the Applicants Pipeline tab.</p>'}
      </div>
    `;
    bindIcsButtons(body, ctx);
    body.querySelectorAll('[data-view-fb]').forEach((b) => {
      b.onclick = async () => {
        const fbs = await api(`/interviews/${b.dataset.viewFb}/feedback`);
        document.getElementById('detailTitle').textContent = 'Interview Feedback';
        document.getElementById('detailBody').innerHTML = fbs.length ? fbs.map((f) => `
          <div class="ws-card"><strong>${esc(f.interviewer_name)}</strong> · <span class="tag">${esc(f.recommendation)}</span> · Rating: ${f.rating}/5 (Tech ${f.technical_score}/5, Comm ${f.communication_score}/5)
          <p><strong>Strengths:</strong> ${esc(f.strengths)}</p>${f.concerns ? `<p><strong>Concerns:</strong> ${esc(f.concerns)}</p>` : ''}</div>`).join('') : '<p class="sub">No feedback submitted yet.</p>';
        fx.openDialog(document.getElementById('dDetail'));
      };
    });
    body.querySelectorAll('[data-cancel-iv]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Cancel this interview and notify participants?')) return;
        await api(`/interviews/${b.dataset.cancelIv}/cancel`, { method: 'PATCH', body: { reason: 'Cancelled by hiring team.' } });
        ctx.toast('Interview cancelled'); renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'staff') {
    const members = await api(`/companies/${user.companyId}/members`);
    body.innerHTML = `
      <div class="ws-card">
        <h3>Invite Company Staff</h3>
        <form id="inviteStaffForm" class="form-grid">
          <div><label>Name</label><input id="stName" required placeholder="Sana Rizvi"></div>
          <div><label>Email</label><input id="stEmail" type="email" required placeholder="staff@company.pk"></div>
          <div><label>Role</label><select id="stRole"><option value="recruiter">Recruiter</option><option value="hiring_manager">Hiring Manager</option><option value="interviewer">Interviewer</option><option value="company_admin">Company Admin</option></select></div>
          <div><label>Temp Password (for new user)</label><input id="stPass" value="Rozgaar@123" required></div>
          <div class="row" style="grid-column:1/-1"><button class="btn pri" type="submit">Invite / Add Staff</button></div>
        </form>
      </div>
      <div class="ws-card">
        <h3>Company Members (${members.length})</h3>
        <div class="stack-list">${members.map((m) => `
          <div class="item-row">
            <div><strong>${esc(m.name)}</strong><div class="sub" style="margin:2px 0 0">${esc(m.email)}</div></div>
            <div class="acts">
              <select data-role-sel="${m.id}" ${m.user_id === user.id ? 'disabled' : ''}>
                ${['company_admin', 'recruiter', 'hiring_manager', 'interviewer'].map((r) => `<option value="${r}" ${m.role === r ? 'selected' : ''}>${r}</option>`).join('')}
              </select>
              ${m.user_id !== user.id ? `<button class="btn xs danger" data-rem-mem="${m.id}">Remove</button>` : '<span class="tag verified">You</span>'}
            </div>
          </div>`).join('')}</div>
      </div>
    `;
    document.getElementById('inviteStaffForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`/companies/${user.companyId}/members/invite`, {
          method: 'POST',
          body: {
            name: document.getElementById('stName').value,
            email: document.getElementById('stEmail').value,
            role: document.getElementById('stRole').value,
            password: document.getElementById('stPass').value,
          },
        });
        ctx.toast('Staff member invited'); renderWorkspace(ctx);
      } catch (err) { ctx.toast(err.message); }
    };
    body.querySelectorAll('[data-role-sel]').forEach((sel) => {
      sel.onchange = async () => {
        await api(`/companies/${user.companyId}/members/${sel.dataset.roleSel}/role`, { method: 'PATCH', body: { role: sel.value } });
        ctx.toast('Role updated');
      };
    });
    body.querySelectorAll('[data-rem-mem]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Remove this member from the company?')) return;
        await api(`/companies/${user.companyId}/members/${b.dataset.remMem}`, { method: 'DELETE' });
        ctx.toast('Member removed'); renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'company') {
    const co = await api(`/companies/${user.companyId}`);
    body.innerHTML = `
      <div class="ws-card">
        <div class="sec-head"><h3>Company Profile Editor</h3><span class="tag ${co.verification_status === 'verified' ? 'verified' : 'warn'}">${esc(co.verification_status)}</span></div>
        <form id="editCoForm">
          <div class="form-grid">
            <div><label>Company Name</label><input id="ecName" value="${esc(co.name)}" required></div>
            <div><label>Industry</label><input id="ecInd" value="${esc(co.industry)}" required></div>
            <div><label>Location</label><input id="ecLoc" value="${esc(co.location)}" required></div>
            <div><label>Company Size</label><input id="ecSize" value="${esc(co.size)}" required></div>
            <div><label>Website</label><input id="ecWeb" value="${esc(co.website || '')}"></div>
            <div><label>Benefits (comma separated)</label><input id="ecBen" value="${esc((co.benefits || []).join(', '))}"></div>
          </div>
          <label>Description</label><textarea id="ecDesc" rows="3">${esc(co.description)}</textarea>
          <div class="row"><button class="btn pri" type="submit">Save Company Profile</button></div>
        </form>
      </div>
    `;
    document.getElementById('editCoForm').onsubmit = async (e) => {
      e.preventDefault();
      await api(`/companies/${user.companyId}`, {
        method: 'PATCH',
        body: {
          name: document.getElementById('ecName').value,
          industry: document.getElementById('ecInd').value,
          location: document.getElementById('ecLoc').value,
          size: document.getElementById('ecSize').value,
          website: document.getElementById('ecWeb').value,
          benefits: document.getElementById('ecBen').value.split(',').map((s) => s.trim()).filter(Boolean),
          description: document.getElementById('ecDesc').value,
        },
      });
      ctx.toast('Company profile updated'); await ctx.refreshApp();
    };
    return;
  }

  if (tab === 'reports') {
    const rep = await api('/reports/hiring');
    body.innerHTML = `
      <div class="ws-card">
        <div class="sec-head">
          <div><h3>Hiring Analytics &amp; Reports</h3><p class="sub" style="margin:0">Average time to hire: <strong>${rep.avgTimeToHireDays} days</strong></p></div>
          <div class="acts">
            <button class="btn sm" id="printRepBtn">Print / Save PDF</button>
            ${user.role === 'company_admin' ? '<button class="btn sm pri" id="csvRepBtn">Export CSV</button>' : ''}
          </div>
        </div>
        <div class="admin-charts">
          <div class="chart-card"><h3>Hiring Funnel</h3>${bars(rep.funnel)}</div>
          <div class="chart-card"><h3>Application Sources</h3>${donut(rep.sourcePerformance.map((s) => ({ label: s.source, count: s.count })))}</div>
        </div>
        <div class="chart-card"><h3>Recruiter Workload</h3>
          ${rep.workload.length ? `<table class="data-table"><thead><tr><th>Recruiter</th><th>Jobs Managed</th><th>Total Applicants</th></tr></thead><tbody>
            ${rep.workload.map((w) => `<tr><td>${esc(w.recruiter || 'Team')}</td><td>${w.jobs_managed}</td><td>${w.total_applicants || 0}</td></tr>`).join('')}
          </tbody></table>` : '<p class="sub">No workload data yet.</p>'}
        </div>
      </div>
    `;
    document.getElementById('printRepBtn').onclick = () => window.print();
    const csvBtn = document.getElementById('csvRepBtn');
    if (csvBtn) {
      csvBtn.onclick = async () => {
        const res = await fetch(apiUrl('/reports/export'), { headers: { Authorization: 'Bearer ' + getToken() } });
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'rozgaar-hiring-report.csv'; a.click();
        URL.revokeObjectURL(url);
      };
    }
  }
}

/* ==================== INTERVIEWER TABS ==================== */
async function renderInterviewerTab(body, ctx) {
  const d = await api('/dashboard/interviewer');
  if (ctx.wsTab === 'overview') {
    body.innerHTML = `
      <div class="admin-stats">
        <article class="stat-card stat-pink"><span>Assigned Interviews</span><b>${d.totals.assigned}</b><small>On your panel</small></article>
        <article class="stat-card stat-orange"><span>Pending Feedback</span><b>${d.totals.pendingFeedback}</b><small>Awaiting scorecard</small></article>
        <article class="stat-card stat-cyan"><span>Submitted</span><b>${d.totals.submitted}</b><small>Completed reviews</small></article>
      </div>
      <div class="ws-card">
        <h3>My Assigned Interview Schedule</h3>
        ${d.interviews.length ? `<div class="stack-list">${d.interviews.map((iv) => `
          <div class="item-row">
            <div>
              <strong>${esc(iv.candidate_name)}</strong> · ${esc(iv.job_title)}
              <div class="sub" style="margin:2px 0 0">${fmtDate(iv.scheduled_at)} (${esc(iv.timezone)}) · ${esc(iv.type)}</div>
            </div>
            <div class="acts">
              <span class="tag ${iv.feedback_submitted ? 'verified' : 'warn'}">${iv.feedback_submitted ? 'Feedback Submitted' : 'Pending Feedback'}</span>
              <button class="btn xs" data-ics="${iv.id}">.ics</button>
              <button class="btn xs pri" data-open-fb="${iv.id}">Submit / Edit Scorecard</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No interviews assigned to you yet.</p>'}
      </div>
    `;
    bindIcsButtons(body, ctx);
    body.querySelectorAll('[data-open-fb]').forEach((b) => {
      b.onclick = () => openFeedbackModal(b.dataset.openFb, ctx);
    });
  } else {
    body.innerHTML = `
      <div class="ws-card">
        <h3>Submitted Evaluations (${d.submittedFeedback.length})</h3>
        ${d.submittedFeedback.length ? `<div class="stack-list">${d.submittedFeedback.map((f) => `
          <div class="item-row">
            <div>
              <strong>${esc(f.candidate_name)}</strong> · ${esc(f.job_title)}
              <div class="sub" style="margin:2px 0 0">Rating: ${f.rating}/5 · Tech: ${f.technical_score}/5 · Comm: ${f.communication_score}/5</div>
              <p style="margin:6px 0 0"><strong>Strengths:</strong> ${esc(f.strengths)}</p>
            </div>
            <span class="tag">${esc(f.recommendation)}</span>
          </div>`).join('')}</div>` : '<p class="sub">You have not submitted any evaluations yet.</p>'}
      </div>
    `;
  }
}

/* ==================== SUPER ADMIN TABS ==================== */
async function renderSuperAdminTab(body, ctx) {
  const tab = ctx.wsTab;

  if (tab === 'overview') {
    const d = await api('/dashboard/platform');
    const adminLegacy = await fetch(apiUrl('/admin/dashboard'), { headers: { Authorization: 'Bearer ' + getToken() } }).then((r) => r.json());
    const dayBars = (adminLegacy.applicationsByDay || d.applicationsByDay || []).map((item) => ({
      label: new Date(item.day + 'T00:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
      count: item.count,
    }));
    body.innerHTML = `
      <div class="admin-stats">
        <article class="stat-card stat-pink"><span>Total Users</span><b>${d.totals.users}</b><small>All platform roles</small></article>
        <article class="stat-card stat-orange"><span>Companies</span><b>${d.totals.companies}</b><small>${d.totals.pendingCompanies} pending verification</small></article>
        <article class="stat-card stat-violet"><span>Jobs</span><b>${d.totals.jobs}</b><small>${d.totals.publishedJobs} published</small></article>
        <article class="stat-card stat-cyan"><span>Applications</span><b>${d.totals.applications}</b><small>${d.totals.openReports} open reports</small></article>
      </div>
      <div class="admin-charts">
        <section class="chart-card"><h3>Applications · last 7 days</h3><div class="week-chart">${dayBars.map((item, idx) => {
          const max = Math.max(1, ...dayBars.map((x) => x.count));
          return `<div class="week-col"><b>${item.count}</b><i style="height:${Math.max(4, (item.count / max) * 100)}%;--bar-color:${chartColors[idx % chartColors.length]}"></i><span>${esc(item.label)}</span></div>`;
        }).join('')}</div></section>
        <section class="chart-card"><h3>Jobs by category</h3>${bars(d.jobsByCategory)}</section>
        <section class="chart-card"><h3>Users by role</h3>${donut(d.usersByRole)}</section>
        <section class="chart-card"><h3>Jobs by type</h3>${donut(d.jobsByType)}</section>
      </div>
    `;
    return;
  }

  if (tab === 'companies') {
    const companies = await api('/admin/companies/pending?status=all');
    body.innerHTML = `
      <div class="ws-card">
        <h3>Company Verification Queue &amp; Directory (${companies.length})</h3>
        <div class="stack-list">${companies.map((c) => `
          <div class="item-row">
            <div>
              <strong>${esc(c.name)}</strong> <span class="tag ${c.verification_status === 'verified' ? 'verified' : c.verification_status === 'pending' ? 'warn' : 'danger'}">${esc(c.verification_status)}</span>
              <div class="sub" style="margin:2px 0 0">${esc(c.industry)} · ${esc(c.location)} · Owner: ${esc(c.owner_email || '—')}</div>
            </div>
            <div class="acts">
              ${c.verification_status !== 'verified' ? `<button class="btn xs pri" data-ver-co="${c.id}" data-st="verified">Verify &amp; Activate</button>` : ''}
              ${c.verification_status !== 'rejected' ? `<button class="btn xs danger" data-ver-co="${c.id}" data-st="rejected">Reject</button>` : ''}
              ${c.verification_status === 'verified' ? `<button class="btn xs" data-ver-co="${c.id}" data-st="suspended">Suspend</button>` : ''}
            </div>
          </div>`).join('')}</div>
      </div>
    `;
    body.querySelectorAll('[data-ver-co]').forEach((b) => {
      b.onclick = async () => {
        const status = b.dataset.st;
        const reason = status === 'verified' ? 'Verified by Super Admin.' : (prompt('Enter reason:', 'Verification rejected') || 'Policy review');
        await api(`/admin/companies/${b.dataset.verCo}/verification`, { method: 'PATCH', body: { status, reason } });
        ctx.toast(`Company marked ${status}`);
        renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'moderation') {
    const [reports, pendingJobs, allJobs] = await Promise.all([
      api('/admin/jobs/reported'),
      api('/admin/jobs/pending'),
      api('/jobs?scope=admin&limit=30'),
    ]);
    body.innerHTML = `
      <div class="ws-card">
        <h3>Reported Jobs (${reports.length})</h3>
        ${reports.length ? `<div class="stack-list">${reports.map((r) => `
          <div class="item-row">
            <div><strong>${esc(r.job_title)}</strong> · ${esc(r.company)}<div class="sub" style="margin:2px 0 0">Reason: ${esc(r.reason)} · By ${esc(r.reporter_email)}</div></div>
            <div class="acts">
              <span class="tag">${esc(r.job_status)}</span>
              <button class="btn xs danger" data-mod-job="${r.job_id}" data-act="hide">Hide Job</button>
              <button class="btn xs" data-mod-job="${r.job_id}" data-act="restore">Restore</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No reported jobs.</p>'}
      </div>
      <div class="ws-card">
        <h3>Pending / Moderated Jobs (${pendingJobs.length})</h3>
        ${pendingJobs.length ? `<div class="stack-list">${pendingJobs.map((j) => `
          <div class="item-row">
            <div><strong>${esc(j.title)}</strong> · ${esc(j.company)} <span class="tag warn">${esc(j.status)}</span></div>
            <div class="acts">
              <button class="btn xs pri" data-mod-job="${j.id}" data-act="approve">Approve</button>
              <button class="btn xs danger" data-mod-job="${j.id}" data-act="reject">Reject</button>
            </div>
          </div>`).join('')}</div>` : '<p class="sub">No jobs awaiting moderation.</p>'}
      </div>
      <div class="ws-card">
        <h3>All Jobs Quick Moderation</h3>
        <div class="stack-list">${(allJobs.items || []).slice(0, 12).map((j) => `
          <div class="item-row">
            <div><strong>${esc(j.title)}</strong> · ${esc(j.company)} <span class="tag">${esc(j.status)}</span></div>
            <div class="acts">
              ${j.status !== 'published' ? `<button class="btn xs pri" data-mod-job="${j.id}" data-act="restore">Publish/Restore</button>` : `<button class="btn xs danger" data-mod-job="${j.id}" data-act="hide">Hide</button>`}
            </div>
          </div>`).join('')}</div>
      </div>
    `;
    body.querySelectorAll('[data-mod-job]').forEach((b) => {
      b.onclick = async () => {
        await api(`/admin/jobs/${b.dataset.modJob}/moderation`, { method: 'PATCH', body: { action: b.dataset.act, reason: 'Reviewed by Super Admin.' } });
        ctx.toast(`Job ${b.dataset.act}d`);
        renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'users') {
    const users = await api('/admin/users');
    body.innerHTML = `
      <div class="ws-card">
        <h3>Platform Users (${users.length})</h3>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Company</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>${users.map((u) => `
            <tr>
              <td>${esc(u.name)}</td>
              <td>${esc(u.email)}</td>
              <td><span class="tag">${esc(u.role)}</span></td>
              <td>${esc(u.company_name || '—')}</td>
              <td><span class="tag ${u.account_status === 'active' ? 'verified' : 'danger'}">${esc(u.account_status)}</span></td>
              <td>${u.id !== ctx.user.id ? `<button class="btn xs" data-u-stat="${u.id}" data-next="${u.account_status === 'active' ? 'suspended' : 'active'}">${u.account_status === 'active' ? 'Suspend' : 'Activate'}</button>` : '—'}</td>
            </tr>`).join('')}
          </tbody>
        </table></div>
      </div>
    `;
    body.querySelectorAll('[data-u-stat]').forEach((b) => {
      b.onclick = async () => {
        await api(`/users/${b.dataset.uStat}/status`, { method: 'PATCH', body: { accountStatus: b.dataset.next } });
        ctx.toast(`User ${b.dataset.next}`);
        renderWorkspace(ctx);
      };
    });
    return;
  }

  if (tab === 'settings') {
    const [cats, settings] = await Promise.all([api('/jobs/categories'), api('/admin/settings')]);
    body.innerHTML = `
      <div class="ws-card">
        <h3>Platform Policy Settings</h3>
        <form id="platSettingsForm">
          <label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="psVerify" style="width:auto" ${settings.require_email_verification === 'true' ? 'checked' : ''}> Require verified email before applying</label>
          <label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="psMod" style="width:auto" ${settings.require_job_moderation === 'true' ? 'checked' : ''}> Require Super Admin moderation before jobs publish</label>
          <label style="display:flex;align-items:center;gap:8px"><input type="checkbox" id="psWithdraw" style="width:auto" ${settings.allow_application_withdraw !== 'false' ? 'checked' : ''}> Allow candidates to withdraw applications</label>
          <div class="row"><button class="btn pri" type="submit">Save Settings</button></div>
        </form>
      </div>
      <div class="ws-card">
        <h3>Job Categories &amp; Skills Taxonomy</h3>
        <form id="catForm" class="bar">
          <input id="catName" placeholder="Category name" required class="bar-input">
          <input id="catSkills" placeholder="Skills (comma separated)" class="bar-input wide">
          <button class="btn pri sm" type="submit">Save Category</button>
        </form>
        <div class="stack-list">${cats.map((c) => `
          <div class="item-row">
            <div><strong>${esc(c.name)}</strong><div class="sub" style="margin:2px 0 0">${(c.skills || []).map((s) => esc(s)).join(', ')}</div></div>
            <button class="btn xs danger" data-del-cat="${c.id}">Remove</button>
          </div>`).join('')}</div>
      </div>
    `;
    document.getElementById('platSettingsForm').onsubmit = async (e) => {
      e.preventDefault();
      await api('/admin/settings', {
        method: 'PATCH',
        body: {
          require_email_verification: String(document.getElementById('psVerify').checked),
          require_job_moderation: String(document.getElementById('psMod').checked),
          allow_application_withdraw: String(document.getElementById('psWithdraw').checked),
        },
      });
      ctx.toast('Platform settings updated');
    };
    document.getElementById('catForm').onsubmit = async (e) => {
      e.preventDefault();
      await api('/admin/categories', { method: 'POST', body: { name: document.getElementById('catName').value, skills: document.getElementById('catSkills').value } });
      ctx.toast('Category saved'); renderWorkspace(ctx);
    };
    body.querySelectorAll('[data-del-cat]').forEach((b) => {
      b.onclick = async () => { await api(`/admin/categories/${b.dataset.delCat}`, { method: 'DELETE' }); renderWorkspace(ctx); };
    });
    return;
  }

  if (tab === 'audit') {
    const logs = await api('/admin/audit-logs?limit=60');
    body.innerHTML = `
      <div class="ws-card">
        <h3>Platform Audit Logs</h3>
        <div class="table-wrap"><table class="data-table">
          <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Entity</th><th>Company</th></tr></thead>
          <tbody>${logs.map((l) => `
            <tr>
              <td>${fmtDate(l.created_at)}</td>
              <td>${esc(l.actor_email || 'System')}</td>
              <td><span class="tag">${esc(l.action)}</span></td>
              <td>${esc(l.entity_type)} #${l.entity_id}</td>
              <td>${esc(l.company_name || 'Platform')}</td>
            </tr>`).join('')}
          </tbody>
        </table></div>
      </div>
    `;
  }
}

/* ==================== SHARED MODAL HELPERS ==================== */
function bindIcsButtons(root, ctx) {
  root.querySelectorAll('[data-ics]').forEach((b) => {
    b.onclick = async () => {
      const res = await fetch(apiUrl(`/interviews/${b.dataset.ics}/ics`), { headers: { Authorization: 'Bearer ' + getToken() } });
      if (!res.ok) return ctx.toast('Failed to export calendar file');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `interview-${b.dataset.ics}.ics`; a.click();
      URL.revokeObjectURL(url);
    };
  });
}

function bindApplicationDetailButtons(root, ctx) {
  root.querySelectorAll('[data-app-detail]').forEach((b) => {
    b.onclick = async () => {
      const app = await api(`/applications/${b.dataset.appDetail}`);
      document.getElementById('detailTitle').textContent = `${app.job_title} · ${app.company}`;
      document.getElementById('detailBody').innerHTML = `
        <p class="sub">Current stage: <strong>${esc(app.status)}</strong> · Resume: ${esc(app.resume_name || 'Profile only')}</p>
        <h4>Status Timeline</h4>
        <div class="timeline">${(app.timeline || []).map((ev) => `
          <div class="timeline-step">
            <strong>${esc(ev.new_status)}</strong> <span class="sub" style="margin:0">· ${fmtDate(ev.created_at)}</span>
            <div>${esc(ev.note || '')}</div>
          </div>`).join('')}</div>
      `;
      fx.openDialog(document.getElementById('dDetail'));
    };
  });
}

function bindStaffAppDetailButtons(root, ctx) {
  root.querySelectorAll('[data-app-staff]').forEach((b) => {
    b.onclick = async () => {
      const app = await api(`/applications/${b.dataset.appStaff}`);
      document.getElementById('detailTitle').textContent = `${app.name} — ${app.job_title}`;
      const prof = app.candidateProfile;
      document.getElementById('detailBody').innerHTML = `
        <div class="ws-card">
          <p><strong>Email:</strong> ${esc(app.email)} · <strong>Current Stage:</strong> <span class="tag">${esc(app.status)}</span></p>
          ${prof ? `<p><strong>Headline:</strong> ${esc(prof.headline || '—')}</p><p><strong>Skills:</strong> ${(prof.skills || []).map((s) => `<span class="tag">${esc(s)}</span>`).join(' ')}</p>` : ''}
          <p><strong>Cover Letter:</strong> ${esc(app.cover_letter || app.note)}</p>
          ${app.resume_id ? `<button class="btn sm" id="dlCandResBtn">Download Resume (${esc(app.resume_name)})</button>` : ''}
        </div>
        <div class="ws-card">
          <h3>Move Pipeline Stage</h3>
          <form id="moveStageForm" class="bar" style="margin:0">
            <select id="nextStageSel" style="flex:1">${PIPELINE_STAGES.map((s) => `<option ${s === app.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
            <input id="stageNoteInput" placeholder="Stage transition note" style="flex:2">
            <button class="btn pri sm" type="submit">Update Stage</button>
          </form>
        </div>
        <div class="ws-card">
          <h3>Internal Hiring Notes (Private to Hiring Team)</h3>
          <form id="addNoteForm" class="bar" style="margin-top:0">
            <input id="intNoteInput" placeholder="Add internal note..." style="flex:1" required>
            <button class="btn sm" type="submit">Add Note</button>
          </form>
          <div class="stack-list">${(app.internalNotes || []).map((n) => `
            <div class="item-row"><div><strong>${esc(n.author_name)}</strong> (${esc(n.author_role)})<div>${esc(n.note)}</div></div><span class="sub">${fmtDate(n.created_at)}</span></div>`).join('') || '<p class="sub">No internal notes yet.</p>'}</div>
        </div>
        <div class="ws-card">
          <h3>Timeline</h3>
          <div class="timeline">${(app.timeline || []).map((ev) => `
            <div class="timeline-step"><strong>${esc(ev.new_status)}</strong> · ${fmtDate(ev.created_at)}<div>${esc(ev.note || '')}</div></div>`).join('')}</div>
        </div>
      `;
      const dlBtn = document.getElementById('dlCandResBtn');
      if (dlBtn) {
        dlBtn.onclick = async () => {
          const res = await fetch(apiUrl(`/resumes/${app.resume_id}/download`), { headers: { Authorization: 'Bearer ' + getToken() } });
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a'); a.href = url; a.download = app.resume_name || 'resume'; a.click();
          URL.revokeObjectURL(url);
        };
      }
      document.getElementById('moveStageForm').onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api(`/applications/${app.id}/status`, {
            method: 'PATCH',
            body: { status: document.getElementById('nextStageSel').value, note: document.getElementById('stageNoteInput').value },
          });
          ctx.toast('Application stage updated');
          fx.closeDialog(document.getElementById('dDetail'));
          renderWorkspace(ctx);
        } catch (err) { ctx.toast(err.message); }
      };
      document.getElementById('addNoteForm').onsubmit = async (e) => {
        e.preventDefault();
        await api(`/applications/${app.id}/notes`, { method: 'POST', body: { note: document.getElementById('intNoteInput').value } });
        ctx.toast('Internal note added');
        b.click();
      };
      fx.openDialog(document.getElementById('dDetail'));
    };
  });
}

async function openScheduleInterviewModal(appId, ctx) {
  const members = await api(`/companies/${ctx.user.companyId}/members`);
  const interviewers = members.filter((m) => ['interviewer', 'hiring_manager', 'recruiter', 'company_admin'].includes(m.role));
  const defaultDt = new Date(Date.now() + 864e5).toISOString().slice(0, 16);

  document.getElementById('detailTitle').textContent = 'Schedule Interview';
  document.getElementById('detailBody').innerHTML = `
    <form id="schedIvForm">
      <div class="form-grid">
        <div><label>Date &amp; Time</label><input id="ivDt" type="datetime-local" value="${defaultDt}" required></div>
        <div><label>Time Zone</label><input id="ivTz" value="Asia/Karachi" required></div>
        <div><label>Type</label><select id="ivType"><option>Video</option><option>Technical</option><option>Phone</option><option>In-person</option></select></div>
        <div><label>Duration (minutes)</label><input id="ivDur" type="number" min="15" max="240" value="45"></div>
      </div>
      <label>Meeting URL / Location</label><input id="ivUrl" value="https://meet.rozgaar.pk/interview" placeholder="https://meet.google.com/...">
      <label>Assign Panel Members</label>
      <div class="stack-list" style="margin:6px 0">${interviewers.map((m) => `
        <label style="display:flex;align-items:center;gap:8px;margin:2px 0"><input type="checkbox" name="ivPanel" value="${m.user_id}" style="width:auto" ${m.role === 'interviewer' ? 'checked' : ''}> ${esc(m.name)} (${esc(m.role)})</label>`).join('')}</div>
      <label>Notes for panel</label><textarea id="ivNotes" rows="2"></textarea>
      <div class="row"><button class="btn pri" type="submit">Send Interview Invitations</button></div>
    </form>
  `;
  document.getElementById('schedIvForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const panelMemberIds = Array.from(document.querySelectorAll('input[name="ivPanel"]:checked')).map((c) => Number(c.value));
      await api(`/applications/${appId}/interviews`, {
        method: 'POST',
        body: {
          scheduledAt: new Date(document.getElementById('ivDt').value).toISOString(),
          timezone: document.getElementById('ivTz').value,
          type: document.getElementById('ivType').value,
          durationMinutes: Number(document.getElementById('ivDur').value),
          meetingUrl: document.getElementById('ivUrl').value,
          panelMemberIds,
          notes: document.getElementById('ivNotes').value,
        },
      });
      ctx.toast('Interview scheduled & invitations sent');
      fx.closeDialog(document.getElementById('dDetail'));
      renderWorkspace(ctx);
    } catch (err) { ctx.toast(err.message); }
  };
  fx.openDialog(document.getElementById('dDetail'));
}

function openFeedbackModal(interviewId, ctx) {
  document.getElementById('detailTitle').textContent = 'Submit Interview Scorecard';
  document.getElementById('detailBody').innerHTML = `
    <form id="ivFbForm">
      <div class="form-grid">
        <div><label>Overall Rating (1-5)</label><select id="fbRate"><option>5</option><option selected>4</option><option>3</option><option>2</option><option>1</option></select></div>
        <div><label>Technical Score (1-5)</label><select id="fbTech"><option>5</option><option selected>4</option><option>3</option><option>2</option><option>1</option></select></div>
        <div><label>Communication (1-5)</label><select id="fbComm"><option>5</option><option selected>4</option><option>3</option><option>2</option><option>1</option></select></div>
        <div><label>Recommendation</label><select id="fbRec"><option>Strong Hire</option><option selected>Hire</option><option>Hold</option><option>No Hire</option></select></div>
      </div>
      <label>Key Strengths</label><textarea id="fbStr" rows="3" required placeholder="Strong fundamentals, clear problem solving..."></textarea>
      <label>Concerns / Follow-ups</label><textarea id="fbCon" rows="2"></textarea>
      <div class="row"><button class="btn pri" type="submit">Submit Feedback</button></div>
    </form>
  `;
  document.getElementById('ivFbForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/interviews/${interviewId}/feedback`, {
        method: 'POST',
        body: {
          rating: Number(document.getElementById('fbRate').value),
          technicalScore: Number(document.getElementById('fbTech').value),
          communicationScore: Number(document.getElementById('fbComm').value),
          recommendation: document.getElementById('fbRec').value,
          strengths: document.getElementById('fbStr').value,
          concerns: document.getElementById('fbCon').value,
        },
      });
      ctx.toast('Interview feedback submitted');
      fx.closeDialog(document.getElementById('dDetail'));
      renderWorkspace(ctx);
    } catch (err) { ctx.toast(err.message); }
  };
  fx.openDialog(document.getElementById('dDetail'));
}

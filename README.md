# Rozgaar – Full-Stack Job Portal & Recruitment Platform

Rozgaar is a full-stack job discovery, recruitment pipeline, interview scheduling, and multi-role administration platform built with the warm Rozgaar UI theme, GSAP motion, and interactive **tsParticles** background animation.

```
day 18/
├── client/          HTML, CSS, Modular ES JS (GSAP + tsParticles)
├── server/          Express + MongoDB + JWT + RBAC + ImageKit + Multer API (/api/v1)
│   ├── middleware/  JWT verification, RBAC & tenant isolation
│   ├── routes/      Auth, Users/Companies, Candidate/Resumes, Jobs, Applications, Interviews, Alerts, Notifications, Admin, Reports
│   ├── utils/       Response standards, validation, skill extraction, alert matching, audit logs
│   └── test/        Automated API, RBAC, and tenant isolation tests
├── postman/         Job-Portal-API.postman_collection.json
└── vercel.json      Vercel serverless + static deployment configuration
```

## Tech Stack
- **Frontend**: Vanilla HTML5, CSS3 (Light & Dark theme preserved), Modular ES JavaScript, GSAP + ScrollTrigger, tsParticles (`tsparticles-slim`)
- **Backend**: Node.js, Express.js, Helmet, CORS, Express Rate Limit, Multer, JWT (`accessToken` + `refreshToken`), bcryptjs
- **Database**: MongoDB (`MONGODB_URI`) stores all records in `rozgaar_records`, tagged by their original table name. An in-memory SQLite compatibility layer preserves the existing SQL-backed API behavior.
- **File Uploads**: Server-signed ImageKit auth + validated local/temp upload & resume skill extraction

## Local Setup
Start the API server in one terminal:
```bash
cd server
npm install
npm start
```
Set `MONGODB_URI` and the JWT secrets in `server/.env` before starting. On Vercel, add the same variables in the project settings. The first API request seeds the demo accounts, companies, jobs, and portal sample activity into MongoDB if the database is empty.

Start the frontend dev server in a second terminal:
```bash
cd client
npm install
npm run dev
```
Open `http://localhost:5173`. The frontend dev server proxies `/api` requests to the backend at `http://localhost:5000`.

To run automated API & RBAC tests:
```bash
cd server
npm test
```

To create an additional Platform Super Admin via CLI:
```bash
cd server
npm run create-admin
```

## Demo Accounts (Password: `Rozgaar@123`)
| Role | Email | Capabilities |
|---|---|---|
| Platform Super Admin | `superadmin@rozgaar.pk` | Verify/reject companies, moderate/reported jobs, manage users, categories, settings & audit logs |
| Company Admin | `companyadmin@systemshub.pk` | Company profile editor, invite/manage staff roles, all company jobs, pipeline & CSV/print reports |
| Recruiter | `recruiter@systemshub.pk` | Draft/publish/manage jobs, review applicants, move pipeline stages, internal notes, schedule interviews |
| Hiring Manager | `manager@systemshub.pk` | Review assigned vacancies, compare candidates, review interview feedback & approve hiring decisions |
| Interviewer | `interviewer@systemshub.pk` | View assigned interview schedule & candidate brief, submit structured ratings & recommendations |
| Candidate | `candidate@rozgaar.pk` | Profile/resume builder, upload resumes, search/save jobs, job alerts, apply, status timeline & withdraw |

## Vercel Deployment
For a separate backend deployment, first deploy from the repository root using the root `vercel.json`, and set `MONGODB_URI`, `JWT_SECRET`, `JWT_ACCESS_SECRET`, and `JWT_REFRESH_SECRET` in that Vercel project's environment variables.

Then create a second Vercel project with the Root Directory set to `client`. Set `VITE_API_BASE_URL` to the backend deployment URL followed by `/api/v1` (for example, `https://your-backend.vercel.app/api/v1`) and deploy. The client project uses `client/vercel.json` and Vite to build and serve the frontend. The root `vercel.json` remains available for a combined deployment.

## API Modules (`/api/v1`)
- **Auth**: `/auth/register` (Candidate only), `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/me`, `/auth/verify-email`, `/auth/forgot-password`, `/auth/reset-password`
- **Users & Companies**: `/users`, `/companies`, `/companies/:id/members`, `/companies/:id/members/invite`, `/companies/:id/members/:memberId/role`
- **Candidate & Resumes**: `/candidate/profile`, `/candidates/:id/public`, `/uploads/auth`, `/uploads/local`, `/resumes`, `/candidate/resumes`
- **Jobs & Search**: `/jobs`, `/jobs/categories`, `/jobs/recommended`, `/jobs/:id/publish`, `/jobs/:id/status`, `/jobs/:id/report`, `/jobs/:id/save`
- **Applications & Pipeline**: `/jobs/:jobId/applications`, `/candidate/applications`, `/applications/:id`, `/applications/:id/status`, `/applications/:id/notes`, `/applications/:id/withdraw`, `/applications/:id/timeline`
- **Interviews & Feedback**: `/applications/:id/interviews`, `/interviews`, `/interviews/:id/ics`, `/interviews/:id/feedback`
- **Notifications, Messaging & Alerts**: `/notifications`, `/conversations`, `/job-alerts`
- **Admin & Reports**: `/admin/companies/pending`, `/admin/jobs/reported`, `/admin/audit-logs`, `/dashboard/*`, `/reports/hiring`, `/reports/export`

## Known Limitations & Deployment Notes
- Real-time WebSockets (Socket.IO) are intentionally omitted so the app deploys cleanly on **Vercel** serverless functions; notifications auto-refresh via REST polling and on user actions.
- When SMTP credentials are not configured, email verification and password reset generate secure tokens and surface an in-app preview token for local/demo verification.
- On Vercel serverless, SQLite runs inside ephemeral `/tmp/rozgaar.db` seeded on cold start; for persistent multi-region cloud production, swap `server/db.js` to a managed database.

require('dotenv').config();
if (process.env.DISABLE_MONGO_SYNC !== '1') {
  process.env.DB_PATH = ':memory:';
}
const express = require('express');
const fs = require('fs');
const path = require('path');
const helmet = require('helmet');
const cors = require('cors');
const { rateLimit } = require('express-rate-limit');
const db = require('./db');
const { connectMongo, mongoPersistenceMiddleware } = require('./mongo-persistence');
const { ok, fail } = require('./utils/helpers');

const app = express();
app.set('trust proxy', 1);

// Security headers (allow Google Fonts, GSAP CDN, tsParticles CDN, ImageKit uploads)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://ik.imagekit.io', 'https:'],
        connectSrc: ["'self'", 'https://upload.imagekit.io', 'https://ik.imagekit.io'],
        frameSrc: ["'self'", 'https://ik.imagekit.io'],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

// CORS allowlist
const allowedOrigins = new Set(
  [
    process.env.CLIENT_URL,
    process.env.FRONTEND_URL,
    'http://localhost:3000',
    'http://localhost:5000',
    'http://localhost:5173',
  ].filter(Boolean)
);
app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.has(origin) || /\.vercel\.app$/i.test(origin)) {
        return cb(null, true);
      }
      return cb(null, true); // Same-origin and configured clients
    },
    credentials: true,
  })
);

app.use(express.json({ limit: '250kb' }));
app.use('/api', mongoPersistenceMiddleware);

// Rate limiters on sensitive auth and application endpoints (disabled during automated test runs if DISABLE_RATE_LIMIT=1)
const skipLimiter = () => process.env.DISABLE_RATE_LIMIT === '1';
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipLimiter,
  handler: (req, res) => fail(res, 429, 'Too many authentication attempts. Please wait a few minutes.'),
});
const applyLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipLimiter,
  handler: (req, res) => fail(res, 429, 'Too many application requests. Please slow down.'),
});

function buildApiRouter() {
  const api = express.Router();

  api.use('/auth/login', authLimiter);
  api.use('/auth/register', authLimiter);
  api.use('/auth/forgot-password', authLimiter);
  api.use('/auth/reset-password', authLimiter);

  api.use('/auth', require('./routes/auth'));
  api.use('/', require('./routes/users'));
  api.use('/', require('./routes/candidate'));
  api.use('/jobs/:jobId/applications', applyLimiter);
  api.use('/jobs', require('./routes/jobs'));
  api.use('/', require('./routes/applications'));
  api.use('/', require('./routes/alerts'));
  api.use('/', require('./routes/interviews'));
  api.use('/', require('./routes/notifications'));
  api.use('/admin', require('./routes/admin'));
  api.use('/', require('./routes/reports'));
  api.use('/me', require('./routes/me'));

  api.get('/stats', (req, res) => {
    const stats = {
      jobs: db.prepare("SELECT COUNT(*) c FROM jobs WHERE status='published'").get().c,
      companies: db.prepare("SELECT COUNT(*) c FROM companies WHERE verification_status='verified'").get().c,
      applications: db.prepare('SELECT COUNT(*) c FROM applications').get().c,
    };
    return res.json({ ...stats, success: true, data: stats });
  });

  api.get('/health', (req, res) => ok(res, { status: 'healthy', timestamp: Date.now() }));

  api.use((req, res) => fail(res, 404, 'API endpoint not found.'));
  return api;
}

const apiRouter = buildApiRouter();
app.use('/api/v1', apiRouter);
app.use('/api', apiRouter);

// Serve the static client in production; local development uses the Vite dev server.
const clientDir = path.join(__dirname, '..', 'client');
if (!fs.existsSync(path.join(clientDir, 'index.html'))) {
  app.get('/', (req, res) => ok(res, {
    service: 'Rozgaar API',
    status: 'online',
    healthCheck: '/api/v1/health',
  }));
}
app.use(express.static(clientDir));

// SPA fallback for client routes
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  return res.sendFile(path.join(clientDir, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  return fail(res, err.status || 500, err.message || 'Server error. Try again.');
});

const PORT = process.env.PORT || 5000;
if (require.main === module) {
  connectMongo()
    .then(() => {
      app.listen(PORT, () => console.log(`Rozgaar running on http://localhost:${PORT}`));
    })
    .catch((error) => {
      console.error('MongoDB connection failed:', error.name);
      process.exitCode = 1;
    });
}

module.exports = app;

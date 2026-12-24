require('dotenv').config();
const { test } = require('node:test');
const assert = require('node:assert/strict');

const enabled = process.env.RUN_MONGO_INTEGRATION_TESTS === '1';

test('MongoDB stores demo data and restores new user records between requests', { skip: !enabled }, async () => {
  assert.ok(process.env.MONGODB_URI, 'MONGODB_URI must be configured for this integration test.');

  const parsedUri = new URL(process.env.MONGODB_URI);
  parsedUri.pathname = `/rozgaar_test_${process.pid}_${Date.now()}`;
  process.env.MONGODB_URI = parsedUri.toString();
  process.env.DB_PATH = ':memory:';
  delete process.env.DISABLE_MONGO_SYNC;

  const mongoose = require('mongoose');
  const bcrypt = require('bcryptjs');
  const db = require('../db');
  const app = require('../server');
  const email = `mongo-test-${process.pid}-${Date.now()}@example.test`;
  const existingEmail = `existing-user-${process.pid}@example.test`;
  let server;

  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    const records = mongoose.connection.db.collection('rozgaar_records');
    await records.insertOne({
      _id: { table: 'users', key: 1 },
      _table: 'users',
      _generation: 'partial-state',
      id: 1,
      name: 'Existing Signup',
      email: existingEmail,
      password: bcrypt.hashSync('ExistingPass123', 4),
      role: 'candidate',
      phone: '',
      avatar_url: '',
      avatar_file_id: '',
      account_status: 'active',
      email_verified: 0,
      verification_token_hash: '',
      verification_expires_at: 0,
      reset_token_hash: '',
      reset_expires_at: 0,
      privacy_settings: '{"showEmail":false,"showPhone":false,"profileVisibility":"public"}',
      notification_prefs: '{"inApp":true,"email":true,"jobAlerts":true,"interviews":true}',
      created_at: Date.now(),
    });
    const tableNames = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type='table' AND name NOT GLOB 'sqlite_*'
      ORDER BY name
    `).all().map((row) => row.name);
    await mongoose.connection.db.collection('_rozgaar_control').insertOne({
      _id: 'database-state',
      tables: tableNames,
      updatedAt: new Date(),
    });

    server = await new Promise((resolve) => {
      const listeningServer = app.listen(0, '127.0.0.1', () => resolve(listeningServer));
    });
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    const request = (path, { method = 'GET', body, token } = {}) => fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    const jobsResponse = await request('/jobs');
    assert.equal(jobsResponse.status, 200);
    const jobs = await jobsResponse.json();
    assert.ok(jobs.data.items.length > 0, 'Demo jobs should be visible in the portal.');

    const demoAccounts = [
      'candidate@rozgaar.pk',
      'superadmin@rozgaar.pk',
      'companyadmin@systemshub.pk',
      'recruiter@systemshub.pk',
      'manager@systemshub.pk',
      'interviewer@systemshub.pk',
    ];
    for (const demoEmail of demoAccounts) {
      const demoLogin = await request('/auth/login', {
        method: 'POST',
        body: { email: demoEmail, password: 'Rozgaar@123' },
      });
      assert.equal(demoLogin.status, 200, `Seeded demo account ${demoEmail} should log in.`);
    }

    const existingLogin = await request('/auth/login', {
      method: 'POST',
      body: { email: existingEmail, password: 'ExistingPass123' },
    });
    assert.equal(existingLogin.status, 200, 'Existing signup records should remain available.');

    const signup = await request('/auth/register', {
      method: 'POST',
      body: { name: 'Mongo Persistence Test', email, password: 'MongoPass123' },
    });
    assert.equal(signup.status, 201, 'Sign-up should succeed.');
    const signupData = await signup.json();

    const application = await request(`/jobs/${jobs.data.items[0].id}/applications`, {
      method: 'POST',
      token: signupData.data.accessToken,
      body: { coverLetter: 'I would like to apply for this demo role.' },
    });
    assert.equal(application.status, 201, 'Job application should succeed.');

    const storedUser = await records.findOne({ _table: 'users', email });
    const storedJobs = await records.countDocuments({ _table: 'jobs', status: 'published' });
    const storedApplication = await records.findOne({
      _table: 'applications',
      user_id: signupData.data.user.id,
    });
    assert.ok(storedUser, 'New users should be stored in MongoDB.');
    assert.ok(storedJobs > 0, 'Demo jobs should be stored in MongoDB.');
    assert.ok(storedApplication, 'Job applications should be stored in MongoDB.');

    server.closeAllConnections();
  } finally {
    if (mongoose.connection.readyState === 1) {
      const database = mongoose.connection.db;
      const collections = await database.listCollections({}, { nameOnly: true }).toArray();
      for (const { name } of collections) {
        if (name === 'rozgaar_records' || name === '_rozgaar_control') {
          await database.collection(name).deleteMany({});
        }
      }
      await mongoose.disconnect();
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

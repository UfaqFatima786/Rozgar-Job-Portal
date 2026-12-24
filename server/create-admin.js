require('dotenv').config();
if (process.env.DISABLE_MONGO_SYNC !== '1') {
  process.env.DB_PATH = ':memory:';
}
const readline = require('readline');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { runWithMongoDatabase } = require('./mongo-persistence');

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      reject(new Error('Run this command in an interactive terminal.'));
      return;
    }

    process.stdout.write(prompt);
    input.setRawMode(true);
    input.resume();
    let value = '';
    const onData = (key) => {
      const char = key.toString('utf8');
      if (char === '\u0003') {
        cleanup();
        reject(new Error('Admin creation cancelled.'));
      } else if (char === '\r' || char === '\n') {
        cleanup();
        process.stdout.write('\n');
        resolve(value);
      } else if (char === '\u007f' || char === '\b') {
        value = value.slice(0, -1);
        process.stdout.write('\b \b');
      } else {
        value += char;
        process.stdout.write('*');
      }
    };
    const cleanup = () => {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
    };
    input.on('data', onData);
  });
}

async function main() {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question) => new Promise((resolve) => prompt.question(question, resolve));
  let name;
  let email;
  try {
    name = (await ask('Super Admin full name: ')).trim();
    email = (await ask('Super Admin email: ')).trim().toLowerCase();
  } finally {
    prompt.close();
  }

  if (!name) throw new Error('Name is required.');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('Enter a valid email address.');

  const password = await readHidden('Admin password (minimum 12 characters): ');
  if (password.length < 12) throw new Error('Admin password must be at least 12 characters.');

  await runWithMongoDatabase(() => {
    if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) {
      throw new Error('That email already has an account. Use a new email for the admin account.');
    }
    const now = Date.now();
    const user = db.prepare(`
      INSERT INTO users(name, email, password, role, account_status, email_verified, created_at)
      VALUES(?, ?, ?, 'super_admin', 'active', 1, ?)
    `).run(name, email, bcrypt.hashSync(password, 10), now);
    db.prepare('INSERT INTO admins(user_id, created_at) VALUES(?, ?)').run(user.lastInsertRowid, now);
  });
  console.log(`Platform Super Admin account created for ${email}. Log in using the website's Log in button.`);
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => db.close());

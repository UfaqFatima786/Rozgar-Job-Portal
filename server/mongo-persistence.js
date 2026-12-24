const crypto = require('crypto');
const mongoose = require('mongoose');
const db = require('./db');

const RECORDS_COLLECTION = 'rozgaar_records';
const CONTROL_COLLECTION = '_rozgaar_control';
const STATE_ID = 'database-state';
const LOCK_ID = 'database-lock';
const LOCK_LEASE_MS = 120000;
const LOCK_WAIT_MS = 7000;
const SQLITE_TABLES = db.prepare(`
  SELECT name FROM sqlite_master
  WHERE type='table' AND name NOT GLOB 'sqlite_*'
  ORDER BY name
`).all().map((row) => row.name);

const TABLE_INFO = new Map(SQLITE_TABLES.map((table) => [
  table,
  db.prepare(`PRAGMA table_info("${table}")`).all(),
]));

let connectionPromise;
let collectionsReady = false;
let dirtyTablesForRequest = null;

function connectMongo() {
  if (mongoose.connection.readyState === 1) return Promise.resolve();
  if (!process.env.MONGODB_URI) {
    return Promise.reject(new Error('MONGODB_URI is required to start the API.'));
  }
  if (!connectionPromise) {
    connectionPromise = mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 10000,
    }).then(() => {
      collectionsReady = false;
      console.log('MongoDB connected');
    }).catch((error) => {
      connectionPromise = null;
      throw error;
    });
  }
  return connectionPromise;
}

function identifier(sql) {
  const match = String(sql).match(/^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z_][A-Za-z0-9_]*)/i);
  return match && SQLITE_TABLES.includes(match[1]) ? match[1] : null;
}

const originalPrepare = db.prepare.bind(db);
db.prepare = function prepareWithWriteTracking(sql) {
  const statement = originalPrepare(sql);
  return new Proxy(statement, {
    get(target, property) {
      if (property === 'run') {
        return (...args) => {
          if (dirtyTablesForRequest) {
            const table = identifier(sql);
            if (table) dirtyTablesForRequest.add(table);
            else SQLITE_TABLES.forEach((name) => dirtyTablesForRequest.add(name));
          }
          return target.run(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};

async function ensureCollections() {
  if (collectionsReady) return;
  const database = mongoose.connection.db;
  const required = [RECORDS_COLLECTION, CONTROL_COLLECTION];
  const existing = new Set(
    (await database.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name)
  );
  for (const name of required) {
    if (existing.has(name)) continue;
    try {
      await database.createCollection(name);
    } catch (error) {
      if (error.code !== 48) throw error;
    }
  }
  await database.collection(RECORDS_COLLECTION).createIndex({ _table: 1 });
  collectionsReady = true;
}

function primaryKeyColumns(table) {
  const keys = TABLE_INFO.get(table)
    .filter((column) => column.pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => column.name);
  if (!keys.length) throw new Error(`SQLite table "${table}" has no primary key.`);
  return keys;
}

function toMongoDocument(table, row) {
  const keys = primaryKeyColumns(table);
  const document = { ...row };
  const key = keys.length === 1
    ? row[keys[0]]
    : Object.fromEntries(keys.map((key) => [key, row[key]]));
  document._id = { table, key };
  document._table = table;
  document._generation = '';
  return document;
}

async function persistTables(tables, updateState = false) {
  if (!tables.length && !updateState) return;
  const generations = new Map(tables.map((table) => [table, crypto.randomUUID()]));
  const operations = [];
  for (const table of tables) {
    const rows = db.prepare(`SELECT * FROM "${table}"`).all();
    const generation = generations.get(table);
    for (const row of rows) {
      const document = toMongoDocument(table, row);
      document._generation = generation;
      operations.push({
        replaceOne: {
          filter: { _id: document._id },
          replacement: document,
          upsert: true,
        },
      });
    }
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const collection = mongoose.connection.db.collection(RECORDS_COLLECTION);
      if (operations.length) {
        await collection.bulkWrite(operations, { session, ordered: true });
      }
      if (tables.length) {
        await collection.deleteMany({
          $or: tables.map((table) => ({
            _table: table,
            _generation: { $ne: generations.get(table) },
          })),
        }, { session });
      }
      if (updateState) {
        await mongoose.connection.db.collection(CONTROL_COLLECTION).updateOne(
          { _id: STATE_ID },
          { $set: { tables: SQLITE_TABLES, updatedAt: new Date() } },
          { upsert: true, session }
        );
      }
    });
  } finally {
    await session.endSession();
  }
}

async function restoreFromMongo() {
  const rowsByTable = new Map();
  for (const table of SQLITE_TABLES) rowsByTable.set(table, []);
  const records = await mongoose.connection.db.collection(RECORDS_COLLECTION)
    .find({ _table: { $in: SQLITE_TABLES } }).toArray();
  for (const record of records) {
    const rows = rowsByTable.get(record._table);
    if (rows) rows.push(record);
  }

  dirtyTablesForRequest = null;
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of SQLITE_TABLES) {
      const columns = TABLE_INFO.get(table);
      db.prepare(`DELETE FROM "${table}"`).run();
      const records = rowsByTable.get(table);
      for (const record of records) {
        const available = columns.filter((column) => Object.prototype.hasOwnProperty.call(record, column.name));
        if (!available.length) continue;
        const names = available.map((column) => `"${column.name}"`).join(', ');
        const placeholders = available.map(() => '?').join(', ');
        db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${placeholders})`)
          .run(...available.map((column) => record[column.name]));
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

async function initializeOrRestore() {
  await ensureCollections();
  const control = mongoose.connection.db.collection(CONTROL_COLLECTION);
  const state = await control.findOne({ _id: STATE_ID });
  if (!state) {
    await persistTables(SQLITE_TABLES, true);
    return;
  }

  const storedTables = new Set(state.tables || []);
  const newTables = SQLITE_TABLES.filter((table) => !storedTables.has(table));
  if (newTables.length) await persistTables(newTables, true);
  await restoreFromMongo();

  const seededTables = new Set();
  dirtyTablesForRequest = seededTables;
  try {
    db.seedDefaults();
  } finally {
    dirtyTablesForRequest = null;
  }
  await persistTables([...seededTables]);
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function acquireLock() {
  const control = mongoose.connection.db.collection(CONTROL_COLLECTION);
  const owner = crypto.randomUUID();
  const expiresAt = () => new Date(Date.now() + LOCK_LEASE_MS);
  const deadline = Date.now() + LOCK_WAIT_MS;

  while (Date.now() < deadline) {
    try {
      await control.updateOne(
        {
          _id: LOCK_ID,
          $or: [
            { expiresAt: { $lte: new Date() } },
            { owner },
          ],
        },
        { $set: { owner, expiresAt: expiresAt() } },
        { upsert: true }
      );
    } catch (error) {
      if (error.code !== 11000) throw error;
    }

    const lock = await control.findOne({ _id: LOCK_ID });
    if (lock && lock.owner === owner) {
      return async () => {
        await control.updateOne(
          { _id: LOCK_ID, owner },
          { $set: { expiresAt: new Date(0) }, $unset: { owner: '' } }
        );
      };
    }
    await wait(100);
  }
  throw new Error('Timed out waiting for the MongoDB request lock.');
}

function rollbackIfOpen() {
  try {
    db.exec('ROLLBACK');
  } catch (error) {
    if (!String(error.message).includes('no transaction is active')) throw error;
  }
}

async function runWithMongoDatabase(action) {
  await connectMongo();
  const release = await acquireLock();
  try {
    await initializeOrRestore();
    const dirtyTables = new Set();
    dirtyTablesForRequest = dirtyTables;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await action();
      if (dirtyTables.size) db.exec('COMMIT');
      else rollbackIfOpen();
      await persistTables([...dirtyTables]);
      return result;
    } catch (error) {
      rollbackIfOpen();
      throw error;
    } finally {
      dirtyTablesForRequest = null;
    }
  } finally {
    await release();
  }
}

async function mongoPersistenceMiddleware(req, res, next) {
  if (process.env.DISABLE_MONGO_SYNC === '1') return next();

  let release;
  let transactionOpen = false;
  let finalizing = false;
  try {
    await connectMongo();
    release = await acquireLock();
    await initializeOrRestore();

    const dirtyTables = new Set();
    dirtyTablesForRequest = dirtyTables;
    db.exec('BEGIN IMMEDIATE');
    transactionOpen = true;

    res.on('close', () => {
      if (finalizing || res.writableEnded) return;
      finalizing = true;
      if (transactionOpen) rollbackIfOpen();
      transactionOpen = false;
      dirtyTablesForRequest = null;
      release().catch((error) => console.error('MongoDB lock release failed:', error.name));
    });

    const originalEnd = res.end;
    res.end = function persistBeforeResponse(...args) {
      if (finalizing) return res;
      finalizing = true;
      void (async () => {
        try {
          if (res.statusCode >= 400 || dirtyTables.size === 0) {
            rollbackIfOpen();
          } else {
            db.exec('COMMIT');
            transactionOpen = false;
            await persistTables([...dirtyTables]);
          }
          transactionOpen = false;
          dirtyTablesForRequest = null;
          await release();
          return originalEnd.apply(res, args);
        } catch (error) {
          if (transactionOpen) rollbackIfOpen();
          transactionOpen = false;
          dirtyTablesForRequest = null;
          try {
            await release();
          } catch (releaseError) {
            console.error('MongoDB lock release failed:', releaseError.name);
          }
          console.error('MongoDB persistence failed:', error.name);
          if (!res.headersSent) {
            res.statusCode = 503;
            res.removeHeader('Content-Length');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            return originalEnd.call(res, JSON.stringify({
              success: false,
              message: 'Data could not be saved. Please try again.',
              error: 'Data could not be saved. Please try again.',
              errors: [],
            }));
          }
          return originalEnd.apply(res, args);
        }
      })();
      return res;
    };

    next();
  } catch (error) {
    if (transactionOpen) rollbackIfOpen();
    dirtyTablesForRequest = null;
    if (release) {
      try {
        await release();
      } catch (releaseError) {
        console.error('MongoDB lock release failed:', releaseError.name);
      }
    }
    console.error('MongoDB request setup failed:', error.name);
    return res.status(503).json({
      success: false,
      message: 'Database is temporarily unavailable. Please try again.',
      error: 'Database is temporarily unavailable. Please try again.',
      errors: [],
    });
  }
}

module.exports = {
  connectMongo,
  mongoPersistenceMiddleware,
  runWithMongoDatabase,
};

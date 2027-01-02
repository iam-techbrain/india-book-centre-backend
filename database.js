require('dotenv').config();
const { Sequelize } = require('sequelize');
const path = require('path');
const fs = require('fs');

const databaseUrl = (process.env.DATABASE_URL || '').trim();

let sequelize;

if (databaseUrl) {
  const isLocalPostgres =
    databaseUrl.includes('localhost') ||
    databaseUrl.includes('127.0.0.1') ||
    databaseUrl.includes('sslmode=disable');

  sequelize = new Sequelize(databaseUrl, {
    dialect: 'postgres',
    logging: false,
    pool: {
      max: 10,
      min: 0,
      acquire: 30000,
      idle: 10000,
      evict: 10000
    },
    retry: {
      max: 3,
      match: [
        /SequelizeConnectionError/,
        /SequelizeConnectionRefusedError/,
        /SequelizeHostNotFoundError/,
        /SequelizeHostNotReachableError/,
        /SequelizeInvalidConnectionError/,
        /SequelizeConnectionTimedOutError/,
        /ECONNRESET/,
        /ETIMEDOUT/,
        /Connection terminated unexpectedly/
      ]
    },
    dialectOptions: {
      keepAlive: true,
      connectionTimeoutMillis: 15000,
      ...(isLocalPostgres
        ? {}
        : {
            ssl: {
              require: true,
              rejectUnauthorized: false
            }
          })
    }
  });
} else {
  // Fallback to local SQLite if DATABASE_URL is not configured
  const defaultDbDir = path.join(__dirname, 'data');
  const dbPath = process.env.DB_STORAGE_PATH || path.join(defaultDbDir, 'library.db');
  const dbDir = path.dirname(dbPath);

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: dbPath,
    logging: false
  });
}

// Helper to connect with automatic retry (handles Neon serverless cold starts)
async function connectWithRetry(maxRetries = 3, delayMs = 2000) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await sequelize.authenticate();
      console.log(
        databaseUrl
          ? `✅ Connected to PostgreSQL database (attempt ${attempt}/${maxRetries})`
          : '✅ Connected to SQLite database with Sequelize ORM'
      );
      return true;
    } catch (err) {
      console.warn(
        `⚠️ Database connection attempt ${attempt}/${maxRetries} failed: ${err.message}`
      );
      if (attempt === maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return false;
}

sequelize.connectWithRetry = connectWithRetry;

module.exports = sequelize;

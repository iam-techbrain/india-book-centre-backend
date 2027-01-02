require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const swaggerUi = require('swagger-ui-express');
const swaggerDocument = require('./swagger.json');
const { sequelize } = require('./models');
const { ensureSchemaColumns } = require('./utils/ensureSchema');
const { redisRouteCache, isRedisReady, invalidatePrefix } = require('./utils/cache');
const { responseMiddleware, sendSuccess, sendError } = require('./utils/response');

// Route controllers
const authRoutes = require('./routes/auth');
const schoolRoutes = require('./routes/schools');
const itemRoutes = require('./routes/items');
const studentRoutes = require('./routes/students');
const masterRoutes = require('./routes/masters');
const reportRoutes = require('./routes/reports');
const userRoutes = require('./routes/users');
const bundleRoutes = require('./routes/bundles');
const schoolAccountRoutes = require('./routes/schoolAccount');
const settingsRoutes = require('./routes/settings');

const app = express();
const PORT = process.env.PORT || 5000;
const APP_NAME = 'Book Distribute Management';

// Application middlewares
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(responseMiddleware);

// Helper middleware to invalidate related Redis caches after mutations on uncached routes
function invalidateCachesAfterMutation(...prefixes) {
  return (req, res, next) => {
    if (isRedisReady() && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          prefixes.forEach((p) => invalidatePrefix(p));
        }
      });
    }
    return next();
  };
}

// Core API endpoints
app.use('/api/auth', authRoutes);
app.use('/api/schools', redisRouteCache('schools', 180, ['reports', 'bundles']), schoolRoutes);
app.use('/api/items', redisRouteCache('items', 120, ['reports', 'bundles']), itemRoutes);
app.use('/api/students', invalidateCachesAfterMutation('reports', 'items', 'bundles'), studentRoutes);
app.use('/api/masters', redisRouteCache('masters', 600, ['items', 'schools']), masterRoutes);
app.use('/api/reports', redisRouteCache('reports', 60), reportRoutes);
app.use('/api/users', userRoutes);
app.use('/api/bundles', invalidateCachesAfterMutation('reports', 'items', 'schools'), bundleRoutes);
app.use('/api/school-accounts', invalidateCachesAfterMutation('reports'), schoolAccountRoutes);
app.use('/api/settings', redisRouteCache('settings', 600), settingsRoutes);

// Interactive Swagger UI documentation
app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument, {
  customSiteTitle: `${APP_NAME} - API Documentation`
}));
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// Serve static production build from frontend/dist if available
const frontendDist = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
}

// Health status check endpoint (also wakes serverless PostgreSQL if sleeping)
app.get('/api/health', async (req, res) => {
  try {
    await sequelize.query('SELECT 1');
    return sendSuccess(res, {
      app: APP_NAME,
      status: 'ONLINE',
      database: sequelize.getDialect(),
      redis: isRedisReady() ? 'CONNECTED' : 'FALLBACK_NO_CACHE',
      docs: `http://localhost:${PORT}/docs`,
      timestamp: new Date().toISOString()
    }, `${APP_NAME} Server is healthy and running`, 200);
  } catch (err) {
    return sendError(res, 'Database health check failed', 503, err.message);
  }
});

// Single Page Application (SPA) fallback for client router
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/docs') || req.path.startsWith('/api-docs')) {
    return next();
  }
  if (fs.existsSync(frontendDist)) {
    return res.sendFile(path.join(frontendDist, 'index.html'));
  }
  return res.send(`
    <div style="font-family: Arial, sans-serif; text-align: center; padding: 60px 20px;">
      <h1 style="color: #1e3a8a;">📚 ${APP_NAME} Backend</h1>
      <p style="color: #475569; font-size: 16px;">Server is running with Express, SQLite & Master Lookup Tables.</p>
      <div style="margin-top: 30px;">
        <a href="/docs" style="display: inline-block; background: #2563eb; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 16px;">
          📖 Open Interactive API Docs (/docs)
        </a>
      </div>
    </div>
  `);
});

// Fallback 404 handler for unrecognized routes
app.use((req, res) => {
  return sendError(res, `Endpoint '${req.originalUrl}' not found`, 404);
});

// Global internal server error handler
app.use((err, req, res, next) => {
  console.error('Unhandled Server Error:', err);
  return sendError(res, 'Internal Server Error', 500, err.message);
});

// Synchronize database tables with 3x retry (handles Neon serverless cold starts) and start HTTP server
async function startServerWithRetry(maxRetries = 3, delayMs = 2500) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (typeof sequelize.connectWithRetry === 'function') {
        await sequelize.connectWithRetry(3, 2000);
      } else {
        await sequelize.authenticate();
      }
      await sequelize.sync();
      await ensureSchemaColumns(sequelize);
      console.log(`✅ All Sequelize Models & Masters synchronized with ${sequelize.getDialect()} database.`);
      app.listen(PORT, () => {
        console.log(`📚 ${APP_NAME} Server is running on: http://localhost:${PORT}`);
        console.log(`📖 API Documentation available at: http://localhost:${PORT}/docs`);
      });
      return;
    } catch (err) {
      console.error(`❌ Database sync attempt ${attempt}/${maxRetries} failed:`, err.message);
      if (attempt === maxRetries) {
        console.error('❌ Exhausted all 3 database startup retries. Exiting.');
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

startServerWithRetry(3, 2500);

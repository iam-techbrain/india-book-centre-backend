const Redis = require('ioredis');

const redisUrl = (process.env.REDIS_URL || '').trim();
let redisClient = null;
let redisReady = false;
let warnedOnce = false;

// Ring buffer of recent cache events so UI can show live cache updates & invalidations
const recentEvents = [];
function pushEvent(action, prefix, key, extra = '') {
  recentEvents.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    action, // 'HIT' | 'SET' | 'INVALIDATE' | 'FLUSH'
    prefix,
    key,
    extra
  });
  if (recentEvents.length > 60) {
    recentEvents.length = 60;
  }
}

if (redisUrl) {
  redisClient = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 3000,
    retryStrategy(times) {
      return Math.min(times * 1000, 30000);
    }
  });

  redisClient.on('ready', () => {
    redisReady = true;
    warnedOnce = false;
    console.log('✅ Connected to Redis cache:', redisUrl);
  });

  redisClient.on('close', () => {
    redisReady = false;
  });

  redisClient.on('error', (err) => {
    redisReady = false;
    if (!warnedOnce) {
      warnedOnce = true;
      console.warn(`⚠️ Redis unavailable (${err.message}). Continuing without cache.`);
    }
  });
}

function isRedisReady() {
  return Boolean(redisClient && redisReady);
}

async function cacheGet(key) {
  if (!isRedisReady()) return null;
  try {
    const raw = await redisClient.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function cacheSet(key, value, ttlSeconds = 300) {
  if (!isRedisReady()) return false;
  try {
    await redisClient.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    return true;
  } catch {
    return false;
  }
}

async function invalidatePrefix(prefix) {
  if (!isRedisReady()) return 0;
  try {
    const pattern = `ibc:${prefix}:*`;
    let cursor = '0';
    let deletedTotal = 0;
    do {
      const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length > 0) {
        await redisClient.del(...keys);
        deletedTotal += keys.length;
      }
    } while (cursor !== '0');
    if (deletedTotal > 0) {
      pushEvent('INVALIDATE', prefix, pattern, `${deletedTotal} key(s) cleared`);
    }
    return deletedTotal;
  } catch {
    return 0;
  }
}

async function flushAppCache() {
  if (!isRedisReady()) return 0;
  try {
    let cursor = '0';
    let deletedTotal = 0;
    do {
      const [nextCursor, keys] = await redisClient.scan(cursor, 'MATCH', 'ibc:*', 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length > 0) {
        await redisClient.del(...keys);
        deletedTotal += keys.length;
      }
    } while (cursor !== '0');
    pushEvent('FLUSH', 'all', 'ibc:*', `${deletedTotal} key(s) flushed`);
    return deletedTotal;
  } catch {
    return 0;
  }
}

async function getRedisInspection() {
  const connected = isRedisReady();
  const maskedUrl = redisUrl ? redisUrl.replace(/\/\/([^:@]+):([^@]+)@/, '//$1:***@') : 'Not Configured';

  if (!connected) {
    return {
      connected: false,
      redis_url: maskedUrl,
      memory_used: '0 B',
      total_keys: 0,
      keys: [],
      recent_events: recentEvents
    };
  }

  try {
    const infoMem = await redisClient.info('memory');
    const memMatch = infoMem.match(/used_memory_human:([^\r\n]+)/);
    const memoryUsed = memMatch ? memMatch[1].trim() : 'N/A';

    let cursor = '0';
    const allKeys = [];
    do {
      const [nextCursor, batch] = await redisClient.scan(cursor, 'MATCH', 'ibc:*', 'COUNT', 100);
      cursor = nextCursor;
      allKeys.push(...batch);
      if (allKeys.length >= 100) break;
    } while (cursor !== '0');

    const keys = await Promise.all(
      allKeys.slice(0, 60).map(async (k) => {
        const [ttl, rawVal] = await Promise.all([
          redisClient.ttl(k).catch(() => -1),
          redisClient.get(k).catch(() => null)
        ]);
        const parts = k.split(':');
        const prefix = parts[1] || 'other';
        const endpoint = parts.slice(2).join(':');
        const sizeBytes = rawVal ? Buffer.byteLength(rawVal, 'utf8') : 0;
        let recordSummary = '';
        if (rawVal) {
          try {
            const parsed = JSON.parse(rawVal);
            if (Array.isArray(parsed?.data)) {
              recordSummary = `${parsed.data.length} record(s)`;
            } else if (parsed?.data && typeof parsed.data === 'object') {
              recordSummary = Object.keys(parsed.data).slice(0, 5).join(', ');
            } else if (parsed?.message) {
              recordSummary = parsed.message;
            }
          } catch {
            recordSummary = `${sizeBytes} bytes`;
          }
        }
        return {
          key: k,
          prefix,
          endpoint,
          ttl_seconds: ttl,
          size_bytes: sizeBytes,
          summary: recordSummary,
          preview: rawVal ? rawVal.slice(0, 1200) : ''
        };
      })
    );

    return {
      connected: true,
      redis_url: maskedUrl,
      memory_used: memoryUsed,
      total_keys: allKeys.length,
      keys,
      recent_events: recentEvents
    };
  } catch (err) {
    return {
      connected: false,
      redis_url: maskedUrl,
      memory_used: 'N/A',
      total_keys: 0,
      keys: [],
      recent_events: recentEvents,
      error: err.message
    };
  }
}

// Express middleware: caches GET responses and auto-invalidates on mutations
function redisRouteCache(prefix, ttlSeconds = 300, alsoInvalidate = []) {
  return async (req, res, next) => {
    if (!isRedisReady()) return next();

    if (req.method === 'GET') {
      const cacheKey = `ibc:${prefix}:${req.originalUrl}`;
      const cached = await cacheGet(cacheKey);
      if (cached) {
        pushEvent('HIT', prefix, req.originalUrl, 'Served from Redis');
        res.setHeader('X-Cache', 'HIT');
        return res.status(200).json(cached);
      }

      const origJson = res.json.bind(res);
      res.json = (body) => {
        if (res.statusCode >= 200 && res.statusCode < 300 && body && body.success !== false) {
          cacheSet(cacheKey, body, ttlSeconds).then((ok) => {
            if (ok) pushEvent('SET', prefix, req.originalUrl, `Cached (${ttlSeconds}s)`);
          });
        }
        res.setHeader('X-Cache', 'MISS');
        return origJson(body);
      };
      return next();
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          invalidatePrefix(prefix);
          alsoInvalidate.forEach((p) => invalidatePrefix(p));
        }
      });
    }

    return next();
  };
}

module.exports = {
  redisClient,
  isRedisReady,
  cacheGet,
  cacheSet,
  invalidatePrefix,
  flushAppCache,
  getRedisInspection,
  redisRouteCache
};

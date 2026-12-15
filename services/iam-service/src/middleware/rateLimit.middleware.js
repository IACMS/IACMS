import { getRedisClient } from '../config/redis.config.js';

const memoryStore = new Map();

export async function _resetRateLimits() {
  memoryStore.clear();
  try {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
      const keys = await redis.keys('ratelimit:*');
      if (keys.length) {
        await redis.del(...keys);
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Creates rate-limiting middleware backed by Redis when available,
 * falling back to in-memory sliding window when Redis is offline or unconfigured.
 */
export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 5,
  message = 'Too many requests, please try again later.',
  keyGenerator = (req) => {
    const forwarded = req.headers['x-forwarded-for'];
    const ip = forwarded
      ? String(forwarded).split(',')[0].trim()
      : (req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || '127.0.0.1');
    return ip;
  },
} = {}) {
  return async function rateLimiter(req, res, next) {
    const clientKey = keyGenerator(req);
    const key = `ratelimit:${clientKey}`;
    const now = Date.now();

    // Memory tracking ensures consistency even during Redis connection transitions
    let memEntry = memoryStore.get(key);
    if (!memEntry || memEntry.resetAt <= now) {
      memEntry = { count: 1, resetAt: now + windowMs };
      memoryStore.set(key, memEntry);
    } else {
      memEntry.count += 1;
    }

    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
      try {
        const count = await redis.incr(key);
        if (count === 1) {
          await redis.pexpire(key, windowMs);
        }
        if (count > max || memEntry.count > max) {
          return res.status(429).json({
            error: 'TOO_MANY_REQUESTS',
            message,
          });
        }
        return next();
      } catch (err) {
        // Fall back to memoryStore
      }
    }

    if (memEntry.count > max) {
      return res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message,
      });
    }

    return next();
  };
}

export const selfRegisterRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many registration requests from this IP. Please try again later.',
});

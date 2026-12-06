import { Redis } from 'ioredis';
import { config } from './config.js';

interface CacheClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  incrWindow(key: string, windowSeconds: number): Promise<number>;
  ping(): Promise<string>;
  quit(): Promise<void>;
}

const memoryStore = new Map<string, { val: string; exp: number }>();

const embeddedCache: CacheClient = {
  async get(key) {
    const item = memoryStore.get(key);
    if (!item) return null;
    if (item.exp > 0 && Date.now() > item.exp) {
      memoryStore.delete(key);
      return null;
    }
    return item.val;
  },
  async set(key, value, ttlSeconds = 300) {
    memoryStore.set(key, {
      val: value,
      exp: ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : 0,
    });
  },
  async del(key) {
    memoryStore.delete(key);
  },
  async incrWindow(key, windowSeconds) {
    const current = await this.get(key);
    const next = (current ? Number(current) : 0) + 1;
    await this.set(key, String(next), windowSeconds);
    return next;
  },
  async ping() {
    return 'PONG';
  },
  async quit() {},
};

let realRedis: Redis | null = null;

function getRealRedis(): Redis {
  if (!realRedis) {
    realRedis = new Redis(config.redisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: true,
    });
  }
  return realRedis;
}

export const cache: CacheClient = {
  async get(key) {
    if (config.useEmbeddedInfra) return embeddedCache.get(key);
    try {
      return await getRealRedis().get(key);
    } catch {
      return null;
    }
  },
  async set(key, value, ttlSeconds = 300) {
    if (config.useEmbeddedInfra) return embeddedCache.set(key, value, ttlSeconds);
    try {
      if (ttlSeconds > 0) {
        await getRealRedis().set(key, value, 'EX', ttlSeconds);
      } else {
        await getRealRedis().set(key, value);
      }
    } catch {
      // Non-fatal cache write error
    }
  },
  async del(key) {
    if (config.useEmbeddedInfra) return embeddedCache.del(key);
    try {
      await getRealRedis().del(key);
    } catch {
      // Non-fatal
    }
  },
  async incrWindow(key, windowSeconds) {
    if (config.useEmbeddedInfra) return embeddedCache.incrWindow(key, windowSeconds);
    const r = getRealRedis();
    const count = await r.incr(key);
    if (count === 1) await r.expire(key, windowSeconds);
    return count;
  },
  async ping() {
    if (config.useEmbeddedInfra) return embeddedCache.ping();
    return getRealRedis().ping();
  },
  async quit() {
    if (config.useEmbeddedInfra) return embeddedCache.quit();
    if (realRedis) {
      await realRedis.quit();
      realRedis = null;
    }
  },
};

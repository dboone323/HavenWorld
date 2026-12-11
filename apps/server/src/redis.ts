import { createClient } from 'redis';
import { logger } from './monitoring/logger';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

export const redis = createClient({
  url: redisUrl,
  disableClientInfo: true,
});
export const redisClient = redis;

redis.on('error', (err) => logger.error('[Redis] Client error:', err));
redis.on('connect', () => logger.info('[Redis] Connected successfully'));
redis.on('reconnecting', () => logger.warn('[Redis] Reconnecting...'));

export const connectRedis = async (): Promise<void> => {
  if (!redis.isOpen) {
    await redis.connect();
    logger.info('[Redis] Ready');
  }
};

export const disconnectRedis = async (): Promise<void> => {
  if (redis.isOpen) {
    await redis.quit();
    logger.info('[Redis] Disconnected');
  }
};


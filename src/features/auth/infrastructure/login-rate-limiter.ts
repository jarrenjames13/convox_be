import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { RedisService } from '../../../core/redis/redis.service';

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_LOCK_MS = 300_000;
const LOGIN_ATTEMPT_LIMIT = 5;

const RECORD_ATTEMPT = `
  local remaining = redis.call('PTTL', KEYS[2])
  if remaining >= 0 then return math.max(1, remaining) end

  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - tonumber(ARGV[1]))
  if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
    redis.call('SET', KEYS[2], '1', 'PX', ARGV[2])
    redis.call('DEL', KEYS[1])
    return tonumber(ARGV[2])
  end

  redis.call('ZADD', KEYS[1], now, ARGV[4])
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  return 0
`;

@Injectable()
export class LoginRateLimiter {
  constructor(private readonly redis: RedisService) {}

  async recordAttempt(identifier: string, ip: string): Promise<number> {
    const key = createHash('sha256')
      .update(JSON.stringify([ip, identifier.trim().toLowerCase()]))
      .digest('hex');
    const prefix = `auth:login:{${key}}`;

    try {
      if (this.redis.client.status !== 'ready' && !(await this.redis.ping())) {
        throw new Error('Redis is unavailable.');
      }
      const remaining = await this.redis.client.eval(
        RECORD_ATTEMPT,
        2,
        `${prefix}:attempts`,
        `${prefix}:locked`,
        LOGIN_WINDOW_MS,
        LOGIN_LOCK_MS,
        LOGIN_ATTEMPT_LIMIT,
        randomUUID(),
      );
      if (typeof remaining !== 'number' || remaining < 0) {
        throw new Error('Unexpected login limiter result.');
      }
      return Math.ceil(remaining / 1000);
    } catch {
      throw new ServiceUnavailableException(
        'Sign-in is temporarily unavailable. Try again shortly.',
      );
    }
  }
}

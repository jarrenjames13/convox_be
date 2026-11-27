import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: Redis;

  constructor(config: ConfigService) {
    this.client = new Redis(config.getOrThrow<string>('REDIS_URL'), {
      maxRetriesPerRequest: null,
      lazyConnect: true,
      commandTimeout: 2000,
      connectTimeout: 2000,
      enableOfflineQueue: false,
    });
  }

  async ping(): Promise<boolean> {
    try {
      if (this.client.status === 'wait') await this.client.connect();
      else if (this.client.status !== 'ready') await this.waitUntilReady();
      return (await this.client.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  private async waitUntilReady(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const client = this.client;
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Redis connection timed out.'));
      }, 2_500);
      function cleanup() {
        clearTimeout(timeout);
        client.off('ready', handleReady);
        client.off('error', handleError);
      }
      function handleReady() {
        cleanup();
        resolve();
      }
      function handleError(error: Error) {
        cleanup();
        reject(error);
      }

      client.on('ready', handleReady);
      client.on('error', handleError);
      if (client.status === 'ready') handleReady();
    });
  }

  onModuleDestroy(): void {
    if (this.client.status !== 'end') this.client.disconnect();
  }
}

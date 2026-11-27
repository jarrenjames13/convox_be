import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import * as argon2 from 'argon2';
import { generateTemporaryPassword } from '../../../core/security/generated-password';
import {
  BOOTSTRAP_REPOSITORY,
  type BootstrapRepository,
} from './bootstrap-repository.port';

const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{2,64}$/;

@Injectable()
export class BootstrapService {
  private readonly setupToken: string | undefined;

  constructor(
    @Inject(BOOTSTRAP_REPOSITORY)
    private readonly repository: BootstrapRepository,
    config: ConfigService,
  ) {
    this.setupToken = config.get<string>('SUPER_ADMIN_BOOTSTRAP_TOKEN');
  }

  async status(): Promise<{ open: boolean }> {
    return { open: this.hasUsableToken() && (await this.repository.isOpen()) };
  }

  async createFirstSuperAdmin(input: {
    setupToken: string;
    username: string;
    ipAddress?: string;
    userAgent?: string;
  }) {
    if (!this.hasUsableToken())
      throw new ConflictException('First-launch setup is closed.');
    if (!constantTimeTokenMatch(this.setupToken!, input.setupToken))
      throw new UnauthorizedException('Invalid setup token.');
    const username = input.username.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(username))
      throw new BadRequestException(
        'Username must use 2 to 64 letters, numbers, dots, underscores, or hyphens.',
      );

    const temporaryPassword = generateTemporaryPassword(16);
    const passwordHash = await argon2.hash(temporaryPassword);
    const created = await this.repository.createFirstSuperAdmin({
      username,
      passwordHash,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    if (!created) throw new ConflictException('First-launch setup is closed.');
    return { username, role: 'SUPER_ADMIN' as const, temporaryPassword };
  }

  private hasUsableToken(): boolean {
    return typeof this.setupToken === 'string' && this.setupToken.length >= 32;
  }
}

function constantTimeTokenMatch(expected: string, provided: string): boolean {
  const expectedHash = createHash('sha256').update(expected).digest();
  const providedHash = createHash('sha256').update(provided).digest();
  return timingSafeEqual(expectedHash, providedHash);
}

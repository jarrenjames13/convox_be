import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PasswordRecoveryEmailer } from '../../application/password-recovery-emailer.port';

@Injectable()
export class ResendPasswordRecoveryEmailer implements PasswordRecoveryEmailer {
  constructor(private readonly config: ConfigService) {}

  async sendPasswordReset(input: {
    to: string;
    resetToken: string;
    expiresAt: Date;
  }): Promise<boolean> {
    const apiKey =
      this.config.get<string>('RESEND_API_KEY') ?? process.env.RESEND_API_KEY;
    const from =
      this.config.get<string>('PASSWORD_RECOVERY_FROM') ??
      process.env.PASSWORD_RECOVERY_FROM;
    const appUrl =
      this.config.get<string>('PUBLIC_APP_URL') ?? process.env.PUBLIC_APP_URL;
    if (!apiKey || !from || !appUrl) return false;

    let resetUrl: string;
    try {
      const url = new URL('/reset-password', appUrl);
      url.searchParams.set('token', input.resetToken);
      resetUrl = url.toString();
    } catch {
      return false;
    }

    const expiry = input.expiresAt.toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    });
    const escapedUrl = escapeHtml(resetUrl);
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: 'Reset your Convox password',
        text: `Use this one-time link to reset your Convox password: ${resetUrl}\n\nThe link expires at ${expiry} UTC. If you did not request this, you can ignore this email.`,
        html: `<p>Use this one-time link to reset your Convox password:</p><p><a href="${escapedUrl}">Reset your password</a></p><p>The link expires at ${expiry} UTC. If you did not request this, you can ignore this email.</p>`,
      }),
    });
    return response.ok;
  }
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&#39;');
}

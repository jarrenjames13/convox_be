import type { ConfigService } from '@nestjs/config';
import { ResendPasswordRecoveryEmailer } from './resend-password-recovery-emailer';

type ResendPayload = {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
};

const originalFetch = global.fetch;

describe('ResendPasswordRecoveryEmailer', () => {
  const fetchMock: jest.MockedFunction<typeof fetch> = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('does not contact the email provider when delivery configuration is missing', async () => {
    const emailer = new ResendPasswordRecoveryEmailer(
      configFor({
        RESEND_API_KEY: '',
        PASSWORD_RECOVERY_FROM: '',
        PUBLIC_APP_URL: '',
      }),
    );

    await expect(
      emailer.sendPasswordReset({
        to: 'agent@example.test',
        resetToken: 'synthetic-token',
        expiresAt: new Date('2026-12-01T12:15:00.000Z'),
      }),
    ).resolves.toBe(false);
    expect(fetchMock.mock.calls).toHaveLength(0);
  });

  it('sends the reset URL through Resend without logging or returning it', async () => {
    const emailer = new ResendPasswordRecoveryEmailer(
      configFor({
        RESEND_API_KEY: 'synthetic-resend-key',
        PASSWORD_RECOVERY_FROM: 'Convox <no-reply@example.test>',
        PUBLIC_APP_URL: 'https://convox.example.test',
      }),
    );

    await expect(
      emailer.sendPasswordReset({
        to: 'agent@example.test',
        resetToken: 'synthetic+one-use-token',
        expiresAt: new Date('2026-12-01T12:15:00.000Z'),
      }),
    ).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.resend.com/emails');
    const init = fetchMock.mock.calls[0][1];
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer synthetic-resend-key',
      'Content-Type': 'application/json',
    });
    const requestBody = init?.body;
    expect(typeof requestBody).toBe('string');
    if (typeof requestBody !== 'string')
      throw new Error('Expected JSON request body.');
    const payload = JSON.parse(requestBody) as ResendPayload;
    expect(payload).toMatchObject({
      from: 'Convox <no-reply@example.test>',
      to: ['agent@example.test'],
      subject: 'Reset your Convox password',
    });
    expect(payload.text).toContain(
      'https://convox.example.test/reset-password?token=synthetic%2Bone-use-token',
    );
    expect(payload.html).toContain('Reset your password');
    expect(payload.text).toContain('expires at');
  });

  it('treats provider rejection as unavailable delivery', async () => {
    fetchMock.mockResolvedValue({ ok: false } as Response);
    const emailer = new ResendPasswordRecoveryEmailer(
      configFor({
        RESEND_API_KEY: 'synthetic-resend-key',
        PASSWORD_RECOVERY_FROM: 'no-reply@example.test',
        PUBLIC_APP_URL: 'https://convox.example.test',
      }),
    );

    await expect(
      emailer.sendPasswordReset({
        to: 'agent@example.test',
        resetToken: 'synthetic-token',
        expiresAt: new Date('2026-12-01T12:15:00.000Z'),
      }),
    ).resolves.toBe(false);
  });
});

function configFor(values: Record<string, string>) {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import request from 'supertest';
import { io, Socket } from 'socket.io-client';
import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../../src/core/database/prisma.service';

const setupToken = `e2e-bootstrap-${randomUUID()}-synthetic-token`;
const username = `seed-${randomUUID().slice(0, 12)}`;
const email = `seed-${randomUUID()}@example.test`;
const newPassword = 'Convox-Onboarded-Password-42';
const originalSetupToken = process.env.SUPER_ADMIN_BOOTSTRAP_TOKEN;

type TestContext = {
  app: INestApplication;
  prisma: PrismaService;
  server: Server;
  baseUrl: string;
};

type SetupCredentials = {
  username: string;
  role: string;
  temporaryPassword: string;
};

type AuthEnvelope = {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    username: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
    fullName: string | null;
    role: string;
    mustChangePassword: boolean;
  };
};

describe('first-launch setup and onboarding (E2E)', () => {
  let context: TestContext | undefined;
  let seededUserId: string | undefined;
  let setupMarkerShouldReset = false;

  afterAll(async () => {
    if (context) {
      try {
        if (seededUserId) {
          await context.prisma.user.deleteMany({ where: { id: seededUserId } });
        }
        if (setupMarkerShouldReset) {
          // The setup marker is intentionally persistent in production. Reset it
          // only after asserting that deleting the synthetic account did not
          // reopen setup, so this dedicated test database is reusable.
          await context.prisma.$executeRaw`
            UPDATE setup_state SET completed_at = NULL WHERE id = 'primary'
          `;
        }
      } finally {
        await context.app.close();
      }
    }

    if (originalSetupToken === undefined) {
      delete process.env.SUPER_ADMIN_BOOTSTRAP_TOKEN;
    } else {
      process.env.SUPER_ADMIN_BOOTSTRAP_TOKEN = originalSetupToken;
    }
  });

  it('keeps setup closed when the bootstrap token is unset', async () => {
    context = await startApplication(undefined);

    const status = await appRequest(context)
      .get('/api/v1/seed/status')
      .expect(200);
    expect(body<{ open: boolean }>(status)).toEqual({ open: false });

    await appRequest(context)
      .post('/api/v1/seed/super-admin')
      .send({ setupToken, username })
      .expect(409);

    await context.app.close();
    context = undefined;
  });

  it('creates a one-time Super Admin credential, restricts pending access, and completes onboarding', async () => {
    context = await startApplication(setupToken);

    const status = await appRequest(context)
      .get('/api/v1/seed/status')
      .expect(200);
    expect(body<{ open: boolean }>(status)).toEqual({ open: true });

    await appRequest(context)
      .post('/api/v1/seed/super-admin')
      .send({ setupToken: 'wrong-synthetic-token', username })
      .expect(401);

    const created = await appRequest(context)
      .post('/api/v1/seed/super-admin')
      .send({ setupToken, username })
      .expect(201);
    expect(created.headers['cache-control']).toMatch(/no-store/i);

    const credentials = body<SetupCredentials>(created);
    expect(credentials).toMatchObject({ username, role: 'SUPER_ADMIN' });
    expect(credentials.temporaryPassword).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(created.body).not.toHaveProperty('passwordHash');
    expect(created.body).not.toHaveProperty('accessToken');
    expect(created.body).not.toHaveProperty('refreshToken');

    const seededUser = await context.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE username = ${username}
    `;
    expect(seededUser).toHaveLength(1);
    seededUserId = seededUser[0].id;
    setupMarkerShouldReset = true;

    const loginResponse = await appRequest(context)
      .post('/api/v1/auth/login')
      .send({
        identifier: username.toUpperCase(),
        password: credentials.temporaryPassword,
      })
      .expect(200);
    const pendingSession = body<AuthEnvelope>(loginResponse);
    expect(pendingSession.user).toMatchObject({
      username,
      role: 'SUPER_ADMIN',
      mustChangePassword: true,
    });
    const initialPendingAccessToken = pendingSession.accessToken;
    const pendingRefreshToken = pendingSession.refreshToken;

    const pendingMe = await appRequest(context)
      .get('/api/v1/auth/me')
      .set(bearer(initialPendingAccessToken))
      .expect(200);
    expect(
      body<{
        user: { mustChangePassword: boolean };
      }>(pendingMe).user.mustChangePassword,
    ).toBe(true);
    expect(JSON.stringify(pendingMe.body)).not.toContain(
      credentials.temporaryPassword,
    );
    await appRequest(context)
      .get('/api/v1/conversations')
      .set(bearer(initialPendingAccessToken))
      .expect(403);
    await appRequest(context)
      .get('/api/v1/agents')
      .set(bearer(initialPendingAccessToken))
      .expect(403);
    await appRequest(context)
      .get('/api/v1/analytics/overview')
      .set(bearer(initialPendingAccessToken))
      .expect(403);

    const invalidPassword = await appRequest(context)
      .patch('/api/v1/auth/onboarding')
      .set(bearer(initialPendingAccessToken))
      .send({
        fullName: 'Synthetic First Admin',
        email,
        currentPassword: credentials.temporaryPassword,
        newPassword: 'alllowercase123',
        confirmPassword: 'alllowercase123',
      })
      .expect(400);
    expect(JSON.stringify(invalidPassword.body)).toContain('uppercase letter');
    await appRequest(context)
      .patch('/api/v1/auth/onboarding')
      .set(bearer(initialPendingAccessToken))
      .send({
        fullName: 'Synthetic First Admin',
        email,
        currentPassword: credentials.temporaryPassword,
        newPassword,
        confirmPassword: `${newPassword}x`,
      })
      .expect(400);
    await appRequest(context)
      .patch('/api/v1/auth/onboarding')
      .set(bearer(initialPendingAccessToken))
      .send({
        fullName: 'Synthetic First Admin',
        email,
        currentPassword: credentials.temporaryPassword,
        newPassword: credentials.temporaryPassword,
        confirmPassword: credentials.temporaryPassword,
      })
      .expect(400);
    await appRequest(context)
      .patch('/api/v1/auth/onboarding')
      .set(bearer(initialPendingAccessToken))
      .send({
        fullName: 'Synthetic First Admin',
        email,
        currentPassword: 'wrong-current-password',
        newPassword,
        confirmPassword: newPassword,
      })
      .expect(401);

    const pendingRefresh = await appRequest(context)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: pendingRefreshToken })
      .expect(200);
    const limitedSession = body<AuthEnvelope>(pendingRefresh);
    expect(limitedSession.user.mustChangePassword).toBe(true);
    const pendingAccessToken = limitedSession.accessToken;
    const currentPendingRefreshToken = limitedSession.refreshToken;

    const pendingSocket = io(`${context.baseUrl}/realtime`, {
      auth: { token: pendingAccessToken },
      transports: ['websocket'],
      reconnection: false,
      timeout: 2000,
    });
    await expectSocketError(pendingSocket);
    pendingSocket.disconnect();

    const completed = await appRequest(context)
      .patch('/api/v1/auth/onboarding')
      .set(bearer(initialPendingAccessToken))
      .send({
        firstName: 'Synthetic',
        lastName: 'First Admin',
        email,
        currentPassword: credentials.temporaryPassword,
        newPassword,
        confirmPassword: newPassword,
      })
      .expect(200);
    const completedSession = body<AuthEnvelope>(completed);
    expect(completedSession.user).toMatchObject({
      username,
      email,
      firstName: 'Synthetic',
      lastName: 'First Admin',
      fullName: 'Synthetic First Admin',
      role: 'SUPER_ADMIN',
      mustChangePassword: false,
    });
    const persistedNames = await context.prisma.user.findUniqueOrThrow({
      where: { id: seededUserId },
      select: { firstName: true, lastName: true, fullName: true },
    });
    expect(persistedNames).toEqual({
      firstName: 'Synthetic',
      lastName: 'First Admin',
      fullName: 'Synthetic First Admin',
    });
    expect(completedSession.accessToken).toEqual(expect.any(String));
    expect(completedSession.refreshToken).toEqual(expect.any(String));

    await appRequest(context)
      .get('/api/v1/auth/me')
      .set(bearer(pendingAccessToken))
      .expect(401);
    await appRequest(context)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: currentPendingRefreshToken })
      .expect(401);
    await appRequest(context)
      .get('/api/v1/auth/me')
      .set(bearer(initialPendingAccessToken))
      .expect(401);
    await appRequest(context)
      .post('/api/v1/auth/login')
      .send({ identifier: username, password: credentials.temporaryPassword })
      .expect(401);
    await appRequest(context)
      .get('/api/v1/auth/me')
      .set(bearer(completedSession.accessToken))
      .expect(200);

    const legacyEmailLogin = await appRequest(context)
      .post('/api/v1/auth/login')
      .send({ email, password: newPassword })
      .expect(200);
    expect(body<AuthEnvelope>(legacyEmailLogin).user.email).toBe(email);

    await context.prisma.user.delete({ where: { id: seededUserId } });
    seededUserId = undefined;
    const closedAfterDeletion = await appRequest(context)
      .get('/api/v1/seed/status')
      .expect(200);
    expect(body<{ open: boolean }>(closedAfterDeletion)).toEqual({
      open: false,
    });
    await appRequest(context)
      .post('/api/v1/seed/super-admin')
      .send({ setupToken, username: `${username}-again` })
      .expect(409);

    await context.prisma.$executeRaw`
      UPDATE setup_state SET completed_at = NULL WHERE id = 'primary'
    `;
    setupMarkerShouldReset = false;
    await context.app.close();
    context = undefined;
  });

  it('serializes simultaneous first-launch account creation', async () => {
    context = await startApplication(setupToken);
    const firstUsername = `first-${randomUUID().slice(0, 12)}`;
    const secondUsername = `second-${randomUUID().slice(0, 12)}`;
    const responses = await Promise.all([
      appRequest(context)
        .post('/api/v1/seed/super-admin')
        .send({ setupToken, username: firstUsername }),
      appRequest(context)
        .post('/api/v1/seed/super-admin')
        .send({ setupToken, username: secondUsername }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    const winner = responses.find((response) => response.status === 201);
    expect(winner?.headers['cache-control']).toMatch(/no-store/i);
    const credentials = body<SetupCredentials>(winner!);
    expect(credentials.temporaryPassword).toMatch(/^[A-Za-z0-9]{16}$/);
    const createdUser = await context.prisma.user.findFirstOrThrow({
      where: { username: credentials.username },
      select: { id: true, role: true, mustChangePassword: true },
    });
    expect(createdUser).toMatchObject({
      role: 'SUPER_ADMIN',
      mustChangePassword: true,
    });
    seededUserId = createdUser.id;
    setupMarkerShouldReset = true;
    await context.prisma.user.update({
      where: { id: seededUserId },
      data: { isActive: false },
    });
    expect(
      body<{ open: boolean }>(
        await appRequest(context).get('/api/v1/seed/status'),
      ),
    ).toEqual({
      open: false,
    });
    await appRequest(context)
      .post('/api/v1/seed/super-admin')
      .send({ setupToken, username: `inactive-${randomUUID().slice(0, 12)}` })
      .expect(409);
    await context.prisma.user.delete({ where: { id: seededUserId } });
    seededUserId = undefined;
    expect(
      body<{ open: boolean }>(
        await appRequest(context).get('/api/v1/seed/status'),
      ),
    ).toEqual({
      open: false,
    });
  });
});

async function startApplication(
  token: string | undefined,
): Promise<TestContext> {
  if (token === undefined) {
    delete process.env.SUPER_ADMIN_BOOTSTRAP_TOKEN;
  } else {
    process.env.SUPER_ADMIN_BOOTSTRAP_TOKEN = token;
  }

  // ConfigModule validates environment during module setup, so reload the
  // module graph after changing the test-only bootstrap secret.
  jest.resetModules();
  const { NestFactory } =
    jest.requireActual<typeof import('@nestjs/core')>('@nestjs/core');
  const { AppModule } = jest.requireActual<
    typeof import('../../src/app.module.js')
  >('../../src/app.module');
  const { configureApp } = jest.requireActual<
    typeof import('../../src/core/config/configure-app.js')
  >('../../src/core/config/configure-app');
  const { PrismaService } = jest.requireActual<
    typeof import('../../src/core/database/prisma.service.js')
  >('../../src/core/database/prisma.service');

  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  configureApp(app);
  await app.init();
  await app.listen(0, '127.0.0.1');
  const server = app.getHttpServer() as Server;
  const address = server.address();
  if (!address || typeof address === 'string') {
    await app.close();
    throw new Error('Expected an HTTP TCP listener.');
  }

  return {
    app,
    prisma: app.get(PrismaService),
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

function appRequest(context: TestContext) {
  return request(context.server);
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function body<T>(response: { body: unknown }): T {
  return response.body as T;
}

function expectSocketError(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('connect_error', () => resolve());
    socket.once('connect', () =>
      reject(new Error('Pending-onboarding socket unexpectedly connected.')),
    );
  });
}

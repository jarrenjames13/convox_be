import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { UserRole } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/core/config/configure-app';
import { RedisService } from '../../src/core/redis/redis.service';
import { PrismaService } from '../../src/core/database/prisma.service';

describe('Account management (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const ids: string[] = [];

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false });
    configureApp(app);
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    app.get(ConfigService).set('PUBLIC_APP_URL', 'https://convox.example.test');
  });

  afterAll(async () => {
    try {
      await prisma?.user.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await app?.close();
    }
  });

  it('scopes management by target role and revokes sessions across re-enabling', async () => {
    const password = 'Synthetic-Management-42!';
    const passwordHash = await argon2.hash(password);
    const api = request(await app.getUrl());

    async function account(role: UserRole, createAgentProfile = false) {
      const username = `managed-${randomUUID()}`;
      const user = await prisma.user.create({
        data: {
          username,
          passwordHash,
          role,
          ...(createAgentProfile ? { agentProfile: { create: {} } } : {}),
        },
      });
      ids.push(user.id);
      const response = await api
        .post('/api/v1/auth/login')
        .send({ identifier: username, password })
        .expect(200);
      const { accessToken, refreshToken } = response.body as {
        accessToken: string;
        refreshToken: string;
      };
      return { ...user, bearer: `Bearer ${accessToken}`, refreshToken };
    }

    const owner = await account('SUPER_ADMIN');
    const otherSuperAdmin = await account('SUPER_ADMIN');
    const admin = await account('ADMIN');
    const peerAdmin = await account('ADMIN', true);
    const agent = await account('AGENT', true);

    await api
      .get('/api/v1/users/admins')
      .set('Authorization', admin.bearer)
      .expect(403);
    await api
      .get('/api/v1/agents')
      .set('Authorization', agent.bearer)
      .expect(403);
    const list = await api
      .get('/api/v1/users/admins')
      .set('Authorization', owner.bearer)
      .expect(200);
    expect(
      (list.body as Array<{ role: UserRole }>).every(
        (user) => user.role === 'ADMIN',
      ),
    ).toBe(true);

    await api
      .patch(`/api/v1/users/admins/${peerAdmin.id}`)
      .set('Authorization', admin.bearer)
      .send({ isActive: false })
      .expect(403);
    await api
      .patch(`/api/v1/agents/${peerAdmin.id}/status`)
      .set('Authorization', admin.bearer)
      .send({ isActive: false })
      .expect(404);
    await api
      .patch(`/api/v1/users/admins/${otherSuperAdmin.id}`)
      .set('Authorization', owner.bearer)
      .send({ isActive: false })
      .expect(404);
    await api
      .patch(`/api/v1/users/admins/${peerAdmin.id}`)
      .set('Authorization', owner.bearer)
      .send({ firstName: 'Test', lastName: 'Admin' })
      .expect(200);

    const availability = '/api/v1/users/managed/username-availability';
    await api
      .post(availability)
      .set('Authorization', agent.bearer)
      .send({ username: 'unused' })
      .expect(403);
    await api
      .post(availability)
      .set('Authorization', admin.bearer)
      .send({ username: 'invalid name' })
      .expect(400);
    await api
      .post(availability)
      .set('Authorization', admin.bearer)
      .send({ username: agent.username.toUpperCase() })
      .expect(200)
      .expect({ available: false });
    await api
      .post(availability)
      .set('Authorization', owner.bearer)
      .send({ username: `available-${randomUUID()}` })
      .expect(200)
      .expect({ available: true });

    for (const [path, actor, target] of [
      [`/api/v1/agents/${agent.id}/status`, admin, agent],
      [`/api/v1/users/admins/${peerAdmin.id}`, owner, peerAdmin],
    ] as const) {
      await api
        .patch(path)
        .set('Authorization', actor.bearer)
        .send({ isActive: false })
        .expect(200);
      await api
        .patch(path)
        .set('Authorization', actor.bearer)
        .send({ isActive: true })
        .expect(200);
      await api
        .get('/api/v1/auth/me')
        .set('Authorization', target.bearer)
        .expect(401);
      await api
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: target.refreshToken })
        .expect(401);
    }

    const agentPath = `/api/v1/users/managed/${agent.id}`;
    await api
      .post(`${agentPath}/temporary-credentials`)
      .set('Authorization', agent.bearer)
      .expect(401);
    await api
      .delete(`/api/v1/users/managed/${peerAdmin.id}`)
      .set('Authorization', admin.bearer)
      .expect(404);
    await api
      .delete(`/api/v1/users/managed/${otherSuperAdmin.id}`)
      .set('Authorization', owner.bearer)
      .expect(404);
    const issued = await api
      .post(`${agentPath}/temporary-credentials`)
      .set('Authorization', admin.bearer)
      .expect(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    const credentials = issued.body as {
      username: string;
      temporaryPassword: string;
    };
    expect(credentials.username).toBe(agent.username);
    expect(issued.body).toMatchObject({
      signInUrl: 'https://convox.example.test/login',
    });
    await api
      .post('/api/v1/auth/login')
      .send({ identifier: agent.username, password })
      .expect(401);
    const signedIn = await api
      .post('/api/v1/auth/login')
      .send({
        identifier: agent.username,
        password: credentials.temporaryPassword,
      })
      .expect(200);
    expect(signedIn.body).toMatchObject({ user: { mustChangePassword: true } });
    const beforeActivity = new Date(Date.now() - 120_000);
    await prisma.user.update({
      where: { id: agent.id },
      data: { lastActivityAt: beforeActivity },
    });
    await api
      .get('/api/v1/auth/me')
      .set(
        'Authorization',
        `Bearer ${(signedIn.body as { accessToken: string }).accessToken}`,
      )
      .expect(200);
    const activeAccount = await prisma.user.findUniqueOrThrow({
      where: { id: agent.id },
    });
    expect(activeAccount.lastActivityAt!.getTime()).toBeGreaterThan(
      beforeActivity.getTime(),
    );
    expect(activeAccount.lastLoginAt).toBeInstanceOf(Date);

    await api.delete(agentPath).set('Authorization', admin.bearer).expect(204);
    await api
      .get(`${agentPath}/removal-impact`)
      .set('Authorization', admin.bearer)
      .expect(404);
    const deleted = await prisma.user.findUniqueOrThrow({
      where: { id: agent.id },
    });
    expect(deleted.isActive).toBe(false);
    expect(deleted.deletedAt).toBeInstanceOf(Date);
    expect(deleted.deletedUsername).toBe(agent.username);
    expect(deleted.fullName).toBe(agent.username);
    await api
      .post(availability)
      .set('Authorization', admin.bearer)
      .send({ username: agent.username })
      .expect(200)
      .expect({ available: true });

    expect(
      (
        await api
          .get('/api/v1/agents')
          .set('Authorization', admin.bearer)
          .expect(200)
      ).body,
    ).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: agent.id })]),
    );
    await api
      .patch(`/api/v1/agents/${agent.id}/status`)
      .set('Authorization', admin.bearer)
      .send({ isActive: true })
      .expect(404);
    await api
      .delete(`/api/v1/users/managed/${peerAdmin.id}`)
      .set('Authorization', owner.bearer)
      .expect(204);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: peerAdmin.id } }))
        .deletedAt,
    ).toBeInstanceOf(Date);
    await api
      .patch(`/api/v1/users/admins/${admin.id}`)
      .set('Authorization', owner.bearer)
      .send({ isActive: false })
      .expect(200);
    await api
      .patch(`/api/v1/users/admins/${admin.id}`)
      .set('Authorization', owner.bearer)
      .send({ isActive: true })
      .expect(200);
    await api
      .delete(`/api/v1/users/managed/${admin.id}`)
      .set('Authorization', owner.bearer)
      .expect(204);
    await api
      .post(availability)
      .set('Authorization', owner.bearer)
      .send({ username: admin.username })
      .expect(200)
      .expect({ available: true });
    const replacement = await api
      .post('/api/v1/users/admins')
      .set('Authorization', owner.bearer)
      .send({ username: admin.username })
      .expect(201);
    const replacementUser = (
      replacement.body as { user: { id: string; username: string } }
    ).user;
    ids.push(replacementUser.id);
    expect(replacementUser.username).toBe(admin.username);
    expect(replacement.body).toMatchObject({
      credentials: { signInUrl: 'https://convox.example.test/login' },
    });
    expect(replacementUser.id).not.toBe(admin.id);
    await api
      .delete(`/api/v1/users/managed/${owner.id}`)
      .set('Authorization', owner.bearer)
      .expect(403);
  });

  it('lets signed-in users update their own profile and replaces old sessions on password change', async () => {
    const password = 'Synthetic-Current-42!';
    const newPassword = 'Synthetic-Changed-42!';
    const username = `self-service-${randomUUID()}`;
    const email = `${username}@example.test`;
    const newEmail = `new-${email}`;
    const { id } = await prisma.user.create({
      data: {
        username,
        email,
        passwordHash: await argon2.hash(password),
        role: 'AGENT',
      },
    });
    ids.push(id);
    const api = request(await app.getUrl());
    const signedIn = await api
      .post('/api/v1/auth/login')
      .send({ identifier: username, password })
      .expect(200);
    const original = signedIn.body as {
      accessToken: string;
      refreshToken: string;
    };
    const bearer = `Bearer ${original.accessToken}`;
    const profile = {
      firstName: 'Sample',
      lastName: 'Agent',
      preferredName: 'Sam',
      email: newEmail,
    };

    await api.patch('/api/v1/auth/me').send(profile).expect(401);
    await api
      .patch('/api/v1/auth/me')
      .set('Authorization', bearer)
      .send(profile)
      .expect(403);
    await api
      .patch('/api/v1/auth/me')
      .set('Authorization', bearer)
      .send({
        ...profile,
        currentPassword: password,
        userId: randomUUID(),
        role: 'SUPER_ADMIN',
      })
      .expect(400);
    const updatedProfile = await api
      .patch('/api/v1/auth/me')
      .set('Authorization', bearer)
      .send({ ...profile, currentPassword: password })
      .expect(200);
    expect(updatedProfile.body).toMatchObject({
      user: { id, role: 'AGENT', fullName: 'Sample Agent', email: newEmail },
    });
    expect(updatedProfile.body).not.toHaveProperty('user.passwordHash');

    const credentials = {
      currentPassword: password,
      newPassword,
      confirmPassword: newPassword,
    };
    await api
      .patch('/api/v1/auth/me/password')
      .set('Authorization', bearer)
      .send({ ...credentials, currentPassword: 'Incorrect-42!' })
      .expect(403);
    await api
      .patch('/api/v1/auth/me/password')
      .set('Authorization', bearer)
      .send({ ...credentials, confirmPassword: 'Different-42!' })
      .expect(400);
    const changed = await api
      .patch('/api/v1/auth/me/password')
      .set('Authorization', bearer)
      .send(credentials)
      .expect(200);
    const next = changed.body as { accessToken: string; refreshToken: string };
    await api.get('/api/v1/auth/me').set('Authorization', bearer).expect(401);
    await api
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: original.refreshToken })
      .expect(401);
    await api
      .post('/api/v1/auth/login')
      .send({ identifier: newEmail, password })
      .expect(401);
    await api
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${next.accessToken}`)
      .expect(200);
    await api
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: next.refreshToken })
      .expect(200);
    await api
      .post('/api/v1/auth/login')
      .send({ identifier: newEmail, password: newPassword })
      .expect(200);
  });

  it('locks password sign-in for five minutes on the sixth attempt', async () => {
    const username = `login-limit-${randomUUID()}`;
    const password = 'Synthetic-Login-42!';
    const user = await prisma.user.create({
      data: {
        username,
        role: 'AGENT',
        passwordHash: await argon2.hash(password),
      },
    });
    ids.push(user.id);
    const api = request(await app.getUrl());
    const redis = app.get(RedisService).client;
    const digest = createHash('sha256')
      .update(JSON.stringify(['127.0.0.1', username]))
      .digest('hex');
    const prefix = `auth:login:{${digest}}`;

    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        await api
          .post('/api/v1/auth/login')
          .send({ identifier: username, password: 'Synthetic-Wrong-42!' })
          .expect(401);
      }
      const limit = await api
        .post('/api/v1/auth/login')
        .send({ identifier: username.toUpperCase(), password })
        .expect('Retry-After', '300')
        .expect(429);
      expect(limit.body).toMatchObject({
        error: { code: 'LOGIN_LOCKED', details: { retryAfterSeconds: 300 } },
      });

      await redis.pexpire(`${prefix}:locked`, 30_000);
      const retry = await api
        .post('/api/v1/auth/login')
        .send({ identifier: username, password })
        .expect(429);
      expect(Number(retry.headers['retry-after'])).toBeLessThanOrEqual(30);
      await api
        .post('/api/v1/auth/login')
        .send({ identifier: `other-${username}`, password })
        .expect(401);

      await redis.pexpireat(`${prefix}:locked`, 0);
      await api
        .post('/api/v1/auth/login')
        .send({ identifier: username, password })
        .expect(200);
    } finally {
      await redis.del(`${prefix}:attempts`, `${prefix}:locked`);
    }
  });
});

import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';
import * as argon2 from 'argon2';
import request from 'supertest';
import { PrismaService } from '../../src/core/database/prisma.service';
import { configureApp } from '../../src/core/config/configure-app';
import { AppModule } from '../../src/app.module';

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const buildNumber = 10_000_000 + (Date.now() % 1_000_000);
const downloadUrl = `https://downloads.example.test/convox-${suffix}.apk`;
const userIds: string[] = [];
let app: INestApplication;
let prisma: PrismaService;
let httpServer: Server;
let superAdminToken: string;
let adminToken: string;
let agentToken: string;
let releaseId: string | undefined;

describe('mobile release policy (E2E)', () => {
  beforeAll(async () => {
    app = await NestFactory.create(AppModule, {
      rawBody: true,
      logger: false,
      abortOnError: false,
    });
    configureApp(app);
    await app.init();
    await app.listen(0, '127.0.0.1');
    httpServer = app.getHttpServer() as Server;
    prisma = app.get(PrismaService);
    superAdminToken = await createUserToken('SUPER_ADMIN');
    adminToken = await createUserToken('ADMIN');
    agentToken = await createUserToken('AGENT');
  });

  afterAll(async () => {
    if (prisma) {
      if (releaseId) {
        await prisma.mobileUpdatePolicy.deleteMany({
          where: { platform: 'ANDROID', channel: 'PRODUCTION' },
        });
        await prisma.auditLog.deleteMany({
          where: { resourceType: 'mobile_release', resourceId: releaseId },
        });
        await prisma.auditLog.deleteMany({
          where: {
            resourceType: 'mobile_update_policy',
            resourceId: 'android:production',
          },
        });
        await prisma.mobileRelease.deleteMany({
          where: { id: releaseId },
        });
      }
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app?.close();
  });

  it('keeps drafts private and gates publishing and forced updates on manual verification', async () => {
    await appRequest()
      .get('/api/v1/mobile/releases/manage?platform=android&channel=production')
      .set(bearer(adminToken))
      .expect(403);
    await appRequest()
      .get('/api/v1/mobile/releases/manage?platform=android&channel=production')
      .set(bearer(agentToken))
      .expect(403);

    const createdResponse = await appRequest()
      .post('/api/v1/mobile/releases')
      .set(bearer(superAdminToken))
      .send(draftInput())
      .expect(201);
    const created = body<MobileRelease>(createdResponse);
    releaseId = created.id;
    expect(created).toMatchObject({
      status: 'DRAFT',
      verificationState: 'UNVERIFIED',
      externalAccessVerified: false,
      downloadPath: null,
      packageName: 'com.convox.messenger',
      buildNumber,
    });
    expect(created).not.toHaveProperty('externalUrl');

    await appRequest()
      .post('/api/v1/mobile/releases')
      .set(bearer(adminToken))
      .send(draftInput())
      .expect(403);
    await appRequest()
      .post(`/api/v1/mobile/releases/${created.id}/publish`)
      .set(bearer(superAdminToken))
      .send({ reason: 'Publish verified Android release.' })
      .expect(400);

    const manage = await appRequest()
      .get('/api/v1/mobile/releases/manage?platform=android&channel=production')
      .set(bearer(superAdminToken))
      .expect(200);
    const managedRelease = body<MobileRelease[]>(manage).find(
      (item) => item.id === created.id,
    );
    expect(managedRelease).toMatchObject({ externalUrl: downloadUrl });
    const publishedBefore = await appRequest()
      .get('/api/v1/mobile/releases?platform=android&channel=production')
      .set(bearer(superAdminToken))
      .expect(200);
    expect(
      body<MobileRelease[]>(publishedBefore).map((item) => item.id),
    ).not.toContain(created.id);

    const policyBefore = await appRequest()
      .get('/api/v1/mobile/update-policy?platform=android&channel=production')
      .expect(200);
    expect(body<UpdatePolicy>(policyBefore)).toMatchObject({
      requiredUpdate: false,
      minimumSupportedBuild: null,
      minimumRelease: null,
    });
    await appRequest()
      .put('/api/v1/mobile/update-policy')
      .set(bearer(adminToken))
      .send({
        platform: 'android',
        channel: 'production',
        minimumSupportedBuild: buildNumber,
        reason: 'Critical security update is ready.',
      })
      .expect(403);
    await appRequest()
      .put('/api/v1/mobile/update-policy')
      .set(bearer(superAdminToken))
      .send({
        platform: 'android',
        channel: 'production',
        reason: 'A missing minimum must not roll the policy back.',
      })
      .expect(400);

    await appRequest()
      .post(`/api/v1/mobile/releases/${created.id}/verify`)
      .set(bearer(superAdminToken))
      .send({ ...verificationInput(), sha256: 'c'.repeat(64) })
      .expect(400);
    const stillUnverified = await prisma.mobileRelease.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stillUnverified.verificationState).toBe('UNVERIFIED');

    const verifiedResponse = await appRequest()
      .post(`/api/v1/mobile/releases/${created.id}/verify`)
      .set(bearer(superAdminToken))
      .send(verificationInput())
      .expect(201);
    const verified = body<MobileRelease>(verifiedResponse);
    expect(verified).toMatchObject({
      status: 'DRAFT',
      verificationState: 'VERIFIED_MANUAL',
      externalAccessVerified: true,
      downloadPath: null,
    });
    expect(verified.verificationMessage).toMatch(
      /did not cryptographically inspect/i,
    );

    const publishedResponse = await appRequest()
      .post(`/api/v1/mobile/releases/${created.id}/publish`)
      .set(bearer(superAdminToken))
      .send({ reason: 'Publish the manually checked build for users.' })
      .expect(201);
    const published = body<MobileRelease>(publishedResponse);
    expect(published).toMatchObject({
      status: 'PUBLISHED',
      verificationState: 'VERIFIED_MANUAL',
      externalAccessVerified: true,
      downloadPath: `/api/v1/mobile/releases/${created.id}/download`,
    });

    await appRequest()
      .get(published.downloadPath ?? '')
      .redirects(0)
      .expect(302)
      .expect('Location', downloadUrl);

    const invalidThreshold = await appRequest()
      .put('/api/v1/mobile/update-policy')
      .set(bearer(superAdminToken))
      .send({
        platform: 'android',
        channel: 'production',
        minimumSupportedBuild: buildNumber + 1,
        reason: 'No published artifact matches this threshold.',
      })
      .expect(400);
    expect(JSON.stringify(invalidThreshold.body)).not.toContain(downloadUrl);

    await appRequest()
      .put('/api/v1/mobile/update-policy')
      .set(bearer(superAdminToken))
      .send({
        platform: 'android',
        channel: 'production',
        minimumSupportedBuild: buildNumber,
        reason: 'Critical security update is ready.',
      })
      .expect(200);
    const requiredPolicy = await appRequest()
      .get('/api/v1/mobile/update-policy?platform=android&channel=production')
      .expect(200);
    expect(body<UpdatePolicy>(requiredPolicy)).toMatchObject({
      platform: 'android',
      channel: 'production',
      requiredUpdate: true,
      minimumSupportedBuild: buildNumber,
      latestRelease: { id: created.id },
      minimumRelease: { id: created.id, downloadPath: published.downloadPath },
    });

    await appRequest()
      .put('/api/v1/mobile/update-policy')
      .set(bearer(superAdminToken))
      .send({
        platform: 'android',
        channel: 'production',
        minimumSupportedBuild: null,
        reason: 'Rollback the forced update while the issue is investigated.',
      })
      .expect(200);
    const rolledBack = await appRequest()
      .get('/api/v1/mobile/update-policy?platform=android&channel=production')
      .expect(200);
    expect(body<UpdatePolicy>(rolledBack)).toMatchObject({
      requiredUpdate: false,
      minimumSupportedBuild: null,
      minimumRelease: null,
      latestRelease: { id: created.id },
    });

    const audit = await appRequest()
      .get('/api/v1/audit-logs')
      .set(bearer(superAdminToken))
      .expect(200);
    const auditItems = body<{
      items: Array<{
        action: string;
        resourceType: string;
        resourceId: string | null;
        actorUserId: string | null;
        metadata: Record<string, unknown> | null;
      }>;
    }>(audit).items;
    expect(auditItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'mobile_release.verified_manually',
          resourceType: 'mobile_release',
        }),
        expect.objectContaining({
          action: 'mobile_release.published',
          resourceType: 'mobile_release',
        }),
        expect.objectContaining({
          action: 'mobile_release.download_opened',
          resourceType: 'mobile_release',
          resourceId: created.id,
          actorUserId: null,
          metadata: {
            platform: 'android',
            channel: 'production',
            buildNumber,
            mode: 'EXTERNAL_REDIRECT',
          },
        }),
        expect.objectContaining({
          action: 'mobile_update_policy.changed',
          resourceType: 'mobile_update_policy',
        }),
      ]),
    );
    const downloadEvent = auditItems.find(
      (item) => item.action === 'mobile_release.download_opened',
    );
    expect(JSON.stringify(downloadEvent)).not.toContain(downloadUrl);
  });
});

type MobileRelease = {
  id: string;
  status: string;
  verificationState: string;
  externalAccessVerified: boolean;
  packageName: string;
  buildNumber: number;
  verificationMessage: string | null;
  downloadPath: string | null;
};

type UpdatePolicy = {
  platform: string;
  channel: string;
  latestRelease: { id: string } | null;
  requiredUpdate: boolean;
  minimumSupportedBuild: number | null;
  minimumRelease: { id: string; downloadPath: string | null } | null;
};

async function createUserToken(role: 'SUPER_ADMIN' | 'ADMIN' | 'AGENT') {
  const username = `mobile-release-${role.toLowerCase()}-${suffix}`;
  const password = `e2e-mobile-release-${role}-password`;
  const user = await prisma.user.create({
    data: {
      username,
      email: `${username}@example.test`,
      fullName: `Mobile Release ${role}`,
      passwordHash: await argon2.hash(password),
      role,
      ...(role === 'AGENT' ? { agentProfile: { create: {} } } : {}),
    },
  });
  userIds.push(user.id);
  const login = await appRequest()
    .post('/api/v1/auth/login')
    .send({ identifier: username, password })
    .expect(200);
  return body<{ accessToken: string }>(login).accessToken;
}

function draftInput() {
  return {
    platform: 'android',
    channel: 'production',
    version: '1.2.0',
    buildNumber,
    releaseNotes: 'Bug fixes and stability improvements.',
    minimumOsVersion: '24',
    packageName: 'com.convox.messenger',
    sha256: 'a'.repeat(64),
    sizeBytes: 14_320_128,
    signingCertificateSha256: 'b'.repeat(64),
    externalUrl: downloadUrl,
  };
}

function verificationInput() {
  return {
    packageName: 'com.convox.messenger',
    version: '1.2.0',
    buildNumber,
    sha256: 'a'.repeat(64),
    sizeBytes: 14_320_128,
    signingCertificateSha256: 'b'.repeat(64),
    externalAccessVerified: true,
  };
}

function appRequest() {
  return request(httpServer);
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function body<T>(response: { body: unknown }): T {
  return response.body as T;
}

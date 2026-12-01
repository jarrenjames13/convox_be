import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as argon2 from 'argon2';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { configureApp } from '../../src/core/config/configure-app';
import { PrismaService } from '../../src/core/database/prisma.service';
import {
  MESSENGER_CLIENT,
  type MessengerClient,
} from '../../src/features/messages/application/messenger-client.port';

const HOST = '127.0.0.1';
const BACKEND_PORT = 4010;
const DIAGNOSTICS_PORT = 4011;
const BACKEND_ORIGIN = `http://${HOST}:${BACKEND_PORT}`;
const DIAGNOSTICS_ORIGIN = `http://${HOST}:${DIAGNOSTICS_PORT}`;

const AGENT_USERNAME = 'postgres-browser-agent';
const AGENT_PASSWORD = 'PostgresBrowser-Agent-42!';
const AGENT_EMAIL = 'postgres-browser-agent@example.test';
const AGENT_FIRST_NAME = 'PostgreSQL';
const AGENT_LAST_NAME = 'Browser Agent';
const AGENT_FULL_NAME = 'PostgreSQL Browser Agent';
const PAGE_META_ID = 'convox-postgres-browser-acceptance-page';
const PAGE_NAME = 'Convox PostgreSQL Acceptance Page';
const CONTACT_PSID = 'convox-postgres-browser-acceptance-customer';
const CONTACT_NAME = 'PostgreSQL Acceptance Customer';
const INBOUND_TEXT = 'Hello from the PostgreSQL acceptance conversation.';
const INBOUND_META_MESSAGE_ID = 'convox-postgres-browser-acceptance-inbound-v1';
const TEST_META_APP_SECRET = 'postgres-browser-acceptance-app-secret-only';

const CUTOFF_AT = new Date('2020-01-01T00:00:00.000Z');
const ALLOWED_BROWSER_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5175',
  'http://127.0.0.1:5175',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

type AcceptanceState = {
  conversationId: string;
  pageName: string;
  contactName: string;
  inboundText: string;
  metaSendCount: number;
  outboundMessageCount: number;
  outboundMessageText: string | null;
};

let fakePageSendCallCount = 0;
let fakeMessageIdSequence = 0;
let acceptanceConversationId: string | null = null;
let nestApp: INestApplication | undefined;
let diagnosticsServer: Server | undefined;
let shutdownPromise: Promise<void> | undefined;
let stopRequested = false;
let runtimeReady = false;

const fakeMessenger: MessengerClient = {
  sendTextMessage(input) {
    if (input.metaPageId === PAGE_META_ID) fakePageSendCallCount += 1;
    fakeMessageIdSequence += 1;
    return Promise.resolve({
      recipientId: input.recipientPsid,
      messageId: `postgres-browser-acceptance-send-${fakeMessageIdSequence}`,
    });
  },
};

function requireSafeTestEnvironment(): {
  databaseUrl: string;
  redisUrl: string;
} {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Set NODE_ENV=test to run the browser acceptance server.');
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL is required for the browser acceptance server.',
    );
  }
  let database: URL;
  try {
    database = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL must be a valid local PostgreSQL URL.');
  }
  const databaseName = decodeURIComponent(
    database.pathname.replace(/^\/+/, ''),
  );
  if (
    !['postgres:', 'postgresql:'].includes(database.protocol) ||
    !isLoopbackHost(database.hostname) ||
    !/(test|e2e|roundrobin|slice8)/i.test(databaseName)
  ) {
    throw new Error(
      'DATABASE_URL must use loopback PostgreSQL and a test, e2e, roundrobin, or slice8 database name.',
    );
  }

  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) {
    throw new Error('REDIS_URL is required for the browser acceptance server.');
  }
  let redis: URL;
  try {
    redis = new URL(redisUrl);
  } catch {
    throw new Error('REDIS_URL must be a valid local Redis URL.');
  }
  const redisPort = Number(redis.port);
  const redisDatabase = Number(redis.pathname.replace(/^\//, ''));
  if (
    !['redis:', 'rediss:'].includes(redis.protocol) ||
    !isLoopbackHost(redis.hostname) ||
    !redis.port ||
    !Number.isInteger(redisPort) ||
    redisPort === 6379 ||
    !Number.isInteger(redisDatabase) ||
    redisDatabase < 1
  ) {
    throw new Error(
      'REDIS_URL must use loopback Redis, an explicit non-6379 port, and database index 1 or higher.',
    );
  }

  return { databaseUrl, redisUrl };
}

function isLoopbackHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(
    hostname.toLowerCase(),
  );
}

function configureTestOnlyEnvironment(redisUrl: string): void {
  process.env.PORT = String(BACKEND_PORT);
  process.env.REDIS_URL = redisUrl;
  process.env.JWT_ACCESS_SECRET =
    'postgres-browser-acceptance-jwt-secret-test-only-42';
  process.env.REFRESH_TOKEN_PEPPER =
    'postgres-browser-acceptance-refresh-pepper-test-only-42';
  process.env.META_APP_ID = 'postgres-browser-acceptance-app-id';
  process.env.META_APP_SECRET = TEST_META_APP_SECRET;
  process.env.META_WEBHOOK_VERIFY_TOKEN =
    'postgres-browser-acceptance-webhook-verify-only';
  process.env.PAGE_CREDENTIAL_ENCRYPTION_KEY =
    'postgres-browser-acceptance-page-key-test-only-42';
  process.env.CORS_ORIGINS = [...ALLOWED_BROWSER_ORIGINS].join(',');
  delete process.env.META_PAGE_ACCESS_TOKEN;
}

async function removeSyntheticRows(prisma: PrismaClient): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    await transaction.webhookEventReceipt.deleteMany({
      where: { pageMetaId: PAGE_META_ID },
    });
    await transaction.facebookPage.deleteMany({
      where: { metaPageId: PAGE_META_ID },
    });
    await transaction.user.deleteMany({
      where: { username: AGENT_USERNAME },
    });
  });
}

async function clearPriorAcceptanceData(databaseUrl: string): Promise<void> {
  const prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  try {
    await prisma.$connect();
    await removeSyntheticRows(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

async function seedAcceptanceData(
  app: INestApplication,
): Promise<AcceptanceState> {
  const prisma = app.get(PrismaService);
  const now = new Date();
  const agent = await prisma.user.create({
    data: {
      username: AGENT_USERNAME,
      email: AGENT_EMAIL,
      firstName: AGENT_FIRST_NAME,
      lastName: AGENT_LAST_NAME,
      fullName: AGENT_FULL_NAME,
      passwordHash: await argon2.hash(AGENT_PASSWORD),
      role: 'AGENT',
      onboardingCompletedAt: now,
      agentProfile: {
        create: {
          presenceStatus: 'ONLINE',
          acceptingConversations: true,
          maxActiveConversations: 10,
          lastSeenAt: now,
        },
      },
    },
    select: { id: true },
  });

  const page = await prisma.facebookPage.create({
    data: {
      metaPageId: PAGE_META_ID,
      name: PAGE_NAME,
      isActive: true,
      conversationStartDate: CUTOFF_AT,
      timeZone: 'UTC',
      cutoffAt: CUTOFF_AT,
      connectionStatus: 'HEALTHY',
    },
    select: { id: true },
  });
  await prisma.pageAgent.create({
    data: {
      pageId: page.id,
      agentId: agent.id,
      isEnabled: true,
      maxActiveConversations: 10,
    },
  });

  await sendSignedSyntheticInbound();
  const conversation = await waitForAssignedConversation(
    prisma,
    page.id,
    agent.id,
  );
  await prisma.contact.update({
    where: { pageId_metaPsid: { pageId: page.id, metaPsid: CONTACT_PSID } },
    data: { displayName: CONTACT_NAME },
  });

  await verifySyntheticAgentLogin();

  acceptanceConversationId = conversation.id;
  fakePageSendCallCount = 0;
  return {
    conversationId: conversation.id,
    pageName: PAGE_NAME,
    contactName: CONTACT_NAME,
    inboundText: INBOUND_TEXT,
    metaSendCount: 0,
    outboundMessageCount: 0,
    outboundMessageText: null,
  };
}

async function sendSignedSyntheticInbound(): Promise<void> {
  const payload = JSON.stringify({
    object: 'page',
    entry: [
      {
        id: PAGE_META_ID,
        messaging: [
          {
            sender: { id: CONTACT_PSID },
            recipient: { id: PAGE_META_ID },
            timestamp: Date.now(),
            message: {
              mid: INBOUND_META_MESSAGE_ID,
              text: INBOUND_TEXT,
            },
          },
        ],
      },
    ],
  });
  const signature = createHmac('sha256', TEST_META_APP_SECRET)
    .update(payload)
    .digest('hex');
  const response = await fetch(`${BACKEND_ORIGIN}/api/v1/webhooks/meta`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${signature}`,
    },
    body: payload,
  });
  if (!response.ok) {
    throw new Error(
      `The signed synthetic webhook was rejected with HTTP ${response.status}.`,
    );
  }
}

async function waitForAssignedConversation(
  prisma: PrismaClient,
  pageId: string,
  agentId: string,
): Promise<{ id: string }> {
  const timeoutAt = Date.now() + 30_000;
  while (Date.now() < timeoutAt) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        pageId,
        contact: { metaPsid: CONTACT_PSID },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        assignedAgentId: true,
        messages: {
          where: {
            direction: 'INBOUND',
            metaMessageId: INBOUND_META_MESSAGE_ID,
          },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (
      conversation?.assignedAgentId === agentId &&
      conversation.messages.length === 1
    ) {
      return { id: conversation.id };
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(
    'The signed synthetic inbound did not produce an assigned conversation and stored history.',
  );
}

async function verifySyntheticAgentLogin(): Promise<void> {
  const response = await fetch(`${BACKEND_ORIGIN}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identifier: AGENT_USERNAME,
      password: AGENT_PASSWORD,
    }),
  });
  if (!response.ok) {
    throw new Error(
      `The seeded browser agent could not sign in (HTTP ${response.status}).`,
    );
  }
}

function startDiagnosticsServer(prisma: PrismaService): Promise<Server> {
  const server = createServer((request, response) => {
    void handleDiagnosticsRequest(request, response, prisma).catch(() => {
      writeJson(response, 500, { error: 'Diagnostics unavailable.' });
    });
  });
  return new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(DIAGNOSTICS_PORT, HOST, () => {
      server.removeListener('error', reject);
      resolveServer(server);
    });
  });
}

async function handleDiagnosticsRequest(
  request: IncomingMessage,
  response: ServerResponse,
  prisma: PrismaService,
): Promise<void> {
  const origin = request.headers.origin;
  if (origin && ALLOWED_BROWSER_ORIGINS.has(origin)) {
    response.setHeader('access-control-allow-origin', origin);
    response.setHeader('vary', 'Origin');
  }
  response.setHeader('cache-control', 'no-store');
  if (request.method === 'OPTIONS') {
    response.setHeader('access-control-allow-methods', 'GET, OPTIONS');
    response.setHeader('access-control-allow-headers', 'content-type');
    response.writeHead(204).end();
    return;
  }
  if (
    request.method !== 'GET' ||
    new URL(request.url ?? '/', DIAGNOSTICS_ORIGIN).pathname !== '/state'
  ) {
    writeJson(response, 404, { error: 'Not found.' });
    return;
  }
  if (!acceptanceConversationId) {
    writeJson(response, 503, {
      error: 'Acceptance conversation is not ready.',
    });
    return;
  }

  const [outboundMessageCount, newestOutboundMessage] = await Promise.all([
    prisma.message.count({
      where: {
        conversationId: acceptanceConversationId,
        direction: 'OUTBOUND',
      },
    }),
    prisma.message.findFirst({
      where: {
        conversationId: acceptanceConversationId,
        direction: 'OUTBOUND',
      },
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      select: { content: true },
    }),
  ]);

  const state: AcceptanceState = {
    conversationId: acceptanceConversationId,
    pageName: PAGE_NAME,
    contactName: CONTACT_NAME,
    inboundText: INBOUND_TEXT,
    metaSendCount: fakePageSendCallCount,
    outboundMessageCount,
    outboundMessageText: newestOutboundMessage?.content ?? null,
  };
  writeJson(response, 200, state);
}

function writeJson(
  response: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(body));
}

function safeFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown failure.';
  return error.message
    .replace(
      /(?:postgres(?:ql)?|rediss?):\/\/[^\s'"<>]+/gi,
      '[service URL redacted]',
    )
    .replace(
      /((?:access_token|password|secret|token)[=:]\s*)[^\s,;]+/gi,
      '$1[redacted]',
    );
}

async function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    let shutdownError: unknown;
    try {
      if (diagnosticsServer?.listening) {
        await new Promise<void>((done, reject) =>
          diagnosticsServer?.close((error) => (error ? reject(error) : done())),
        );
      }
    } catch (error) {
      shutdownError = error;
    }
    try {
      if (nestApp) await nestApp.close();
    } catch (error) {
      shutdownError ??= error;
    }

    const databaseUrl = process.env.DATABASE_URL?.trim();
    if (databaseUrl) {
      const prisma = new PrismaClient({
        datasources: { db: { url: databaseUrl } },
      });
      try {
        await prisma.$connect();
        await removeSyntheticRows(prisma);
        console.log('Removed the synthetic PostgreSQL acceptance records.');
      } catch (error) {
        shutdownError ??= error;
      } finally {
        try {
          await prisma.$disconnect();
        } catch (error) {
          shutdownError ??= error;
        }
      }
    }
    if (shutdownError) {
      if (shutdownError instanceof Error) throw shutdownError;
      throw new Error('Acceptance server cleanup failed.', {
        cause: shutdownError,
      });
    }
  })();
  return shutdownPromise;
}

function requestShutdown(signal: NodeJS.Signals): void {
  stopRequested = true;
  if (!runtimeReady || shutdownPromise) return;
  console.log(`Received ${signal}; stopping the acceptance server.`);
  void shutdown().catch(() => {
    console.error('Acceptance shutdown or synthetic-data cleanup failed.');
    process.exitCode = 1;
  });
}

async function main(): Promise<void> {
  let testModule: TestingModule | undefined;
  try {
    const { databaseUrl, redisUrl } = requireSafeTestEnvironment();
    configureTestOnlyEnvironment(redisUrl);
    process.on('SIGINT', () => requestShutdown('SIGINT'));
    process.on('SIGTERM', () => requestShutdown('SIGTERM'));

    await clearPriorAcceptanceData(databaseUrl);

    const appModule = createRequire(__filename)(
      '../../src/app.module',
    ) as typeof import('../../src/app.module.js');
    testModule = await Test.createTestingModule({
      imports: [appModule.AppModule],
    })
      .overrideProvider(MESSENGER_CLIENT)
      .useValue(fakeMessenger)
      .compile();
    nestApp = testModule.createNestApplication({
      rawBody: true,
      logger: false,
      abortOnError: false,
    });
    configureApp(nestApp);
    await nestApp.init();
    await nestApp.listen(BACKEND_PORT, HOST);

    const prisma = nestApp.get(PrismaService);
    const initialState = await seedAcceptanceData(nestApp);
    acceptanceConversationId = initialState.conversationId;
    diagnosticsServer = await startDiagnosticsServer(prisma);
    runtimeReady = true;

    console.log('PostgreSQL browser acceptance server is ready.');
    console.log(`Backend: ${BACKEND_ORIGIN}`);
    console.log(`Diagnostics: ${DIAGNOSTICS_ORIGIN}/state`);
    console.log(`Username: ${AGENT_USERNAME}`);
    console.log(`Page: ${PAGE_NAME}`);
    console.log(`Contact: ${CONTACT_NAME}`);
    console.log(`Conversation: ${initialState.conversationId}`);
    if (stopRequested) await shutdown();
  } catch (error) {
    console.error(
      `Acceptance server failed: ${safeFailureReason(error)} No connection URLs or environment values were logged.`,
    );
    process.exitCode = 1;
    if (nestApp || diagnosticsServer) {
      try {
        await shutdown();
      } catch {
        console.error('Acceptance cleanup failed.');
      }
    } else if (testModule) {
      await testModule.close();
    }
  }
}

if (require.main === module) {
  void main();
}

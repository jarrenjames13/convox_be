import { ConfigService } from '@nestjs/config';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentsService } from '../src/features/agents/application/agents.service';
import { AgentInboxService } from '../src/features/agents/inbox/agent-inbox.service';
import { AnalyticsService } from '../src/features/analytics/application/analytics.service';
import { LoginRateLimiter } from '../src/features/auth/infrastructure/login-rate-limiter';
import { AuthService } from '../src/features/auth/application/auth.service';
import { FacebookOAuthService } from '../src/features/auth/application/facebook-oauth.service';
import { ReplyAttemptService } from '../src/features/messages/application/reply-attempt.service';
import { BootstrapService } from '../src/features/bootstrap/application/bootstrap.service';
import { ConversationsService } from '../src/features/conversations/application/conversations.service';
import { FacebookPagesService } from '../src/features/facebook-pages/application/facebook-pages.service';
import { PageHistorySyncService } from '../src/features/facebook-pages/application/page-history-sync.service';
import { MetaWebhookService } from '../src/features/webhooks/application/meta-webhook.service';
import { WebhookReceiptReviewService } from '../src/features/webhooks/application/webhook-receipt-review.service';
import { UsersService } from '../src/features/users/application/users.service';
import { AgentsController } from '../src/features/agents/presentation/http/agents.controller';
import { AgentInboxController } from '../src/features/agents/inbox/agent-inbox.controller';
import { AnalyticsController } from '../src/features/analytics/presentation/http/analytics.controller';
import { AuthController } from '../src/features/auth/presentation/http/auth.controller';
import { FacebookOAuthController } from '../src/features/auth/presentation/http/facebook-oauth.controller';
import { BootstrapController } from '../src/features/bootstrap/presentation/http/bootstrap.controller';
import { ConversationsController } from '../src/features/conversations/presentation/http/conversations.controller';
import { FacebookPagesController } from '../src/features/facebook-pages/presentation/http/facebook-pages.controller';
import { MetaWebhookController } from '../src/features/webhooks/presentation/http/meta-webhook.controller';
import { WebhookReceiptReviewController } from '../src/features/webhooks/presentation/http/webhook-receipt-review.controller';
import { ManagedAccountsService } from '../src/features/users/application/managed-accounts.service';
import { ManagedAccountsController } from '../src/features/users/presentation/http/managed-accounts.controller';
import { UsersController } from '../src/features/users/presentation/http/users.controller';
import { HealthController } from '../src/health/health.controller';
import { JwtAuthGuard } from '../src/core/security/jwt-auth.guard';
import { PermissionsGuard } from '../src/core/security/permissions.guard';
import { PrismaService } from '../src/core/database/prisma.service';
import { RedisService } from '../src/core/redis/redis.service';
import { AuditViewerController } from '../src/features/audit-viewer/audit-viewer.controller';
import { AuditViewerService } from '../src/features/audit-viewer/audit-viewer.service';
import { PasswordRecoveryController } from '../src/features/password-recovery/presentation/http/password-recovery.controller';
import { PasswordRecoveryService } from '../src/features/password-recovery/application/password-recovery.service';
import {
  QuickRepliesController,
  WorkspaceQuickRepliesController,
} from '../src/features/quick-replies/presentation/http/quick-replies.controller';
import { QuickRepliesService } from '../src/features/quick-replies/application/quick-replies.service';
import { MobileReleasesController } from '../src/features/mobile-releases/mobile-releases.controller';
import { MobileReleasesService } from '../src/features/mobile-releases/mobile-releases.service';
import { AuditLogService } from '../src/features/audit/audit-log.service';

@Module({
  controllers: [
    HealthController,
    AuthController,
    FacebookOAuthController,
    BootstrapController,
    AgentsController,
    AgentInboxController,
    FacebookPagesController,
    WebhookReceiptReviewController,
    ConversationsController,
    UsersController,
    ManagedAccountsController,
    AnalyticsController,
    MetaWebhookController,
    AuditViewerController,
    PasswordRecoveryController,
    QuickRepliesController,
    WorkspaceQuickRepliesController,
    MobileReleasesController,
  ],
  providers: [
    ConfigService,
    { provide: AuthService, useValue: {} },
    { provide: LoginRateLimiter, useValue: {} },
    { provide: FacebookOAuthService, useValue: {} },
    { provide: BootstrapService, useValue: {} },
    { provide: AgentsService, useValue: {} },
    { provide: AgentInboxService, useValue: {} },
    { provide: FacebookPagesService, useValue: {} },
    { provide: PageHistorySyncService, useValue: {} },
    { provide: ConversationsService, useValue: {} },
    { provide: ReplyAttemptService, useValue: {} },
    { provide: UsersService, useValue: {} },
    { provide: ManagedAccountsService, useValue: {} },
    { provide: AnalyticsService, useValue: {} },
    { provide: MetaWebhookService, useValue: {} },
    { provide: WebhookReceiptReviewService, useValue: {} },
    { provide: PrismaService, useValue: {} },
    { provide: RedisService, useValue: {} },
    { provide: JwtService, useValue: {} },
    { provide: JwtAuthGuard, useValue: {} },
    { provide: PermissionsGuard, useValue: {} },
    { provide: AuditViewerService, useValue: {} },
    { provide: PasswordRecoveryService, useValue: {} },
    { provide: QuickRepliesService, useValue: {} },
    { provide: MobileReleasesService, useValue: {} },
    { provide: AuditLogService, useValue: {} },
  ],
})
class OpenApiGenerationModule {}

async function generateOpenApi(): Promise<void> {
  const app = await NestFactory.create(OpenApiGenerationModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    app.setGlobalPrefix('api');
    const config = new DocumentBuilder()
      .setTitle('Convox Backend API')
      .setDescription('Convox Messenger conversation API')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    const output = resolve(process.cwd(), 'docs/api/openapi.json');
    mkdirSync(resolve(process.cwd(), 'docs/api'), { recursive: true });
    writeFileSync(output, `${JSON.stringify(document, null, 2)}\n`);
    process.stdout.write(`Generated ${output}\n`);
  } finally {
    await app.close();
  }
}

void generateOpenApi().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown failure';
  process.stderr.write(`OpenAPI generation failed: ${message}\n`);
  process.exitCode = 1;
});

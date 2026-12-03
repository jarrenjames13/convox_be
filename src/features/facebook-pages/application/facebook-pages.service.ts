import { HttpStatus, Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApplicationException } from '../../../core/common/application.exception';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import { FACEBOOK_PAGE_CONNECTION_CHECKER } from './facebook-page-credentials.port';
import type { FacebookPageConnectionChecker } from './facebook-page-credentials.port';
import { PAGES_REPOSITORY } from './pages-repository.port';
import type {
  PageConfiguration,
  PageAgentInput,
  PagesRepository,
} from './pages-repository.port';
import {
  currentDateInTimeZone,
  FutureConversationStartDateError,
  InvalidConversationStartDateError,
  InvalidConversationTimeZoneError,
  resolveConversationCutoff,
} from '../domain/conversation-start-cutoff';
import { PageCredentialCipher } from '../infrastructure/adapters/page-credential-cipher';
import { AssignmentsService } from '../../assignments/application/assignments.service';

type RequestContext = {
  actorUserId: string;
  ipAddress?: string;
  userAgent?: string;
};

export type PageConfigurationResponse = Omit<
  PageConfiguration,
  'credentialRef' | 'conversationStartDate'
> & {
  conversationStartDate: string | null;
  hasCredentials: boolean;
};

@Injectable()
export class FacebookPagesService implements OnModuleInit {
  constructor(
    @Inject(PAGES_REPOSITORY) private readonly repository: PagesRepository,
    private readonly config: ConfigService,
    private readonly credentialCipher: PageCredentialCipher,
    @Inject(FACEBOOK_PAGE_CONNECTION_CHECKER)
    private readonly connectionChecker: FacebookPageConnectionChecker,
    private readonly assignments: AssignmentsService,
  ) {}

  async onModuleInit(): Promise<void> {
    const pageId = this.config.get<string>('META_PAGE_ID')?.trim();
    if (pageId) await this.repository.upsertConfiguredPage(pageId);
  }

  list(actor: Pick<AuthenticatedUser, 'id' | 'role'>) {
    return this.repository.listPages(actor);
  }

  async listConfiguration(): Promise<PageConfigurationResponse[]> {
    const pages = await this.repository.listPageConfigurations();
    return pages.map(toConfigurationResponse);
  }

  async createConfiguration(
    input: {
      metaPageId: string;
      name: string;
      category?: string | null;
      humanAgentEnabled?: boolean;
      conversationStartDate: string;
      timeZone?: string;
      accessToken: string;
    } & RequestContext,
  ): Promise<PageConfigurationResponse> {
    const metaPageId = input.metaPageId.trim();
    const name = input.name.trim();
    const accessToken = input.accessToken.trim();
    if (!metaPageId || !name || !accessToken) this.invalidPageConfiguration();
    const timeZone = input.timeZone?.trim() || 'Asia/Manila';
    const { date, cutoffAt } = resolveStartDate(
      input.conversationStartDate,
      timeZone,
    );
    const credential = this.credentialCipher.seal(accessToken);
    try {
      const page = await this.repository.createPageConfiguration({
        metaPageId,
        name,
        category: normalizeCategory(input.category),
        humanAgentEnabled: input.humanAgentEnabled ?? false,
        conversationStartDate: date,
        timeZone,
        cutoffAt,
        credential,
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
      return toConfigurationResponse(page);
    } catch (error) {
      if (isUniqueConstraint(error)) {
        throw new ApplicationException(
          'FACEBOOK_PAGE_ALREADY_CONFIGURED',
          'A Facebook Page with this ID is already configured.',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
  }

  async updateConfiguration(
    input: {
      pageId: string;
      name?: string;
      category?: string | null;
      humanAgentEnabled?: boolean;
      conversationStartDate?: string;
      timeZone?: string;
      accessToken?: string;
      confirmBackfill?: boolean;
    } & RequestContext,
  ): Promise<PageConfigurationResponse> {
    const current = await this.repository.findPageConfiguration(input.pageId);
    if (!current) this.pageNotFound();

    const timeZone = input.timeZone?.trim() || current.timeZone;
    const startDate =
      input.conversationStartDate ??
      (current.conversationStartDate
        ? current.conversationStartDate.toISOString().slice(0, 10)
        : undefined);
    const start =
      startDate &&
      (input.conversationStartDate !== undefined ||
        input.timeZone !== undefined)
        ? resolveStartDate(startDate, timeZone)
        : undefined;
    const token = input.accessToken?.trim();
    if (input.accessToken !== undefined && !token)
      this.invalidPageConfiguration();
    const credential = token ? this.credentialCipher.seal(token) : undefined;
    const result = await this.repository.updatePageConfiguration({
      id: input.pageId,
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.category !== undefined
        ? { category: normalizeCategory(input.category) }
        : {}),
      ...(input.humanAgentEnabled !== undefined
        ? { humanAgentEnabled: input.humanAgentEnabled }
        : {}),
      ...(start
        ? { conversationStartDate: start.date, cutoffAt: start.cutoffAt }
        : {}),
      ...(input.conversationStartDate !== undefined ||
      input.timeZone !== undefined
        ? { timeZone }
        : {}),
      ...(input.confirmBackfill !== undefined
        ? { confirmBackfill: input.confirmBackfill }
        : {}),
      ...(credential ? { credential } : {}),
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    if (result.status === 'missing') this.pageNotFound();
    if (result.status === 'backfill_confirmation_required') {
      throw new ApplicationException(
        'PAGE_BACKFILL_CONFIRMATION_REQUIRED',
        'Moving the conversation start date earlier requires explicit backfill confirmation.',
        HttpStatus.CONFLICT,
      );
    }
    if (result.status === 'sync_active') {
      throw new ApplicationException(
        'PAGE_SYNC_ALREADY_ACTIVE',
        'Wait for the active Page history sync to finish before changing the conversation start date.',
        HttpStatus.CONFLICT,
      );
    }
    return toConfigurationResponse(result.page);
  }

  async checkConnection(input: RequestContext & { pageId: string }): Promise<{
    page: PageConfigurationResponse;
    verified: boolean;
    message: string;
  }> {
    const page = await this.repository.findPageConfiguration(input.pageId);
    if (!page) this.pageNotFound();
    if (!page.credentialRef) {
      throw new ApplicationException(
        'FACEBOOK_PAGE_NOT_CONFIGURED',
        'Add a Page access token before checking the connection.',
        HttpStatus.CONFLICT,
      );
    }
    const storedCredential = await this.repository.findPageCredential(
      page.credentialRef,
    );
    if (!storedCredential) {
      throw new ApplicationException(
        'PAGE_CREDENTIAL_VAULT_UNAVAILABLE',
        'Facebook Page credentials are unavailable.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    let result: { name: string; category: string | null };
    try {
      result = await this.connectionChecker.checkPage({
        metaPageId: page.metaPageId,
        accessToken: this.credentialCipher.open(storedCredential),
      });
    } catch (error) {
      if (isCredentialVaultError(error)) throw error;
      const updated = await this.repository.updatePageConnectionCheck({
        id: page.id,
        isHealthy: false,
        actorUserId: input.actorUserId,
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });
      if (!updated) this.pageNotFound();
      return {
        page: toConfigurationResponse(updated),
        verified: false,
        message:
          error instanceof ApplicationException &&
          error.code === 'FACEBOOK_PAGE_CONNECTION_CHECK_FAILED'
            ? error.message
            : 'The Page could not be verified. Check its access token, permissions, and webhook subscription.',
      };
    }

    const updated = await this.repository.updatePageConnectionCheck({
      id: page.id,
      isHealthy: true,
      name: result.name,
      category: result.category,
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    if (!updated) this.pageNotFound();
    return {
      page: toConfigurationResponse(updated),
      verified: true,
      message:
        'The Page token, permissions, and webhook subscription are valid.',
    };
  }

  async setActive(
    input: RequestContext & { pageId: string; isActive: boolean },
  ): Promise<PageConfigurationResponse> {
    const result = await this.repository.setPageActive({
      id: input.pageId,
      isActive: input.isActive,
      actorUserId: input.actorUserId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
    });
    if (result.status === 'missing') this.pageNotFound();
    if (result.status === 'not_ready') {
      throw new ApplicationException(
        'FACEBOOK_PAGE_CONFIGURATION_NOT_READY',
        'Verify the Page connection and set a conversation start date before activating it.',
        HttpStatus.CONFLICT,
      );
    }
    if (input.isActive) await this.assignments.recoverPageBacklog(input.pageId);
    return toConfigurationResponse(result.page);
  }

  async listAgents(pageId: string) {
    const agents = await this.repository.listPageAgents(pageId);
    if (!agents) this.pageNotFound();
    return agents;
  }

  async assignAgent(input: PageAgentInput) {
    const result = await this.repository.assignAgent(input);
    if (result === 'page_missing') this.pageNotFound();
    if (result === 'agent_missing') {
      throw new ApplicationException(
        'AGENT_NOT_FOUND',
        'An active agent account is required.',
        HttpStatus.NOT_FOUND,
      );
    }
    await this.assignments.recoverPageBacklog(input.pageId);
    return { pageId: input.pageId, agentId: input.agentId, isEnabled: true };
  }

  async removeAgent(input: Omit<PageAgentInput, 'maxActiveConversations'>) {
    const result = await this.repository.removeAgent(input);
    if (!result.removed) {
      throw new ApplicationException(
        'AGENT_NOT_ASSIGNED_TO_PAGE',
        'The agent is not associated with this Facebook Page.',
        HttpStatus.NOT_FOUND,
      );
    }
    await this.assignments.recoverAllPageBacklogs();
    return { pageId: input.pageId, agentId: input.agentId, removed: true };
  }

  private pageNotFound(): never {
    throw new ApplicationException(
      'FACEBOOK_PAGE_NOT_FOUND',
      'Facebook Page not found.',
      HttpStatus.NOT_FOUND,
    );
  }

  private invalidPageConfiguration(): never {
    throw new ApplicationException(
      'INVALID_FACEBOOK_PAGE_CONFIGURATION',
      'The Facebook Page settings are invalid.',
      HttpStatus.BAD_REQUEST,
    );
  }
}

function resolveStartDate(dateOnly: string, timeZone: string) {
  try {
    const cutoffAt = resolveConversationCutoff(dateOnly, timeZone);
    if (dateOnly > currentDateInTimeZone(timeZone)) {
      throw new FutureConversationStartDateError();
    }
    const [year, month, day] = dateOnly.split('-').map(Number);
    return { date: new Date(Date.UTC(year, month - 1, day)), cutoffAt };
  } catch (error) {
    if (error instanceof InvalidConversationTimeZoneError) {
      throw new ApplicationException(
        'INVALID_CONVERSATION_TIME_ZONE',
        error.message,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (error instanceof InvalidConversationStartDateError) {
      throw new ApplicationException(
        'INVALID_CONVERSATION_START_DATE',
        error.message,
        HttpStatus.BAD_REQUEST,
      );
    }
    if (error instanceof FutureConversationStartDateError) {
      throw new ApplicationException(
        'FUTURE_CONVERSATION_START_DATE',
        error.message,
        HttpStatus.BAD_REQUEST,
      );
    }
    throw error;
  }
}

function normalizeCategory(category: string | null | undefined) {
  if (category === undefined || category === null) return category;
  const normalized = category.trim();
  return normalized || null;
}

function toConfigurationResponse(
  page: PageConfiguration,
): PageConfigurationResponse {
  const { credentialRef, conversationStartDate, ...safePage } = page;
  return {
    ...safePage,
    conversationStartDate: conversationStartDate
      ? conversationStartDate.toISOString().slice(0, 10)
      : null,
    hasCredentials: Boolean(credentialRef),
  };
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function isCredentialVaultError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'PAGE_CREDENTIAL_VAULT_UNAVAILABLE'
  );
}

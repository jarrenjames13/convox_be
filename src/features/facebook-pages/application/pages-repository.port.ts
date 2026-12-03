import type { PageConnectionStatus, UserRole } from '@prisma/client';
import type { PageMembershipRemovalResult } from '../../assignments/application/assignment-repository.port';

export const PAGES_REPOSITORY = Symbol('PAGES_REPOSITORY');

export interface PageSummary {
  id: string;
  metaPageId: string;
  name: string;
  category: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PageConfiguration {
  id: string;
  metaPageId: string;
  name: string;
  category: string | null;
  isActive: boolean;
  humanAgentEnabled: boolean;
  conversationStartDate: Date | null;
  timeZone: string;
  cutoffAt: Date | null;
  credentialRef: string | null;
  connectionStatus: PageConnectionStatus;
  lastConnectionCheckAt: Date | null;
  lastSyncAt: Date | null;
  backfillPending: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PageCredentialRecord {
  secretRef: string;
  keyId: string;
  encryptedToken: string;
  nonce: string;
  authTag: string;
}

export interface PageAgentInput {
  pageId: string;
  agentId: string;
  maxActiveConversations?: number | null;
  actorUserId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface PagesRepository {
  listPages(actor: { id: string; role: UserRole }): Promise<PageSummary[]>;
  listPageConfigurations(): Promise<PageConfiguration[]>;
  findPageConfiguration(id: string): Promise<PageConfiguration | null>;
  findPageCredential(secretRef: string): Promise<PageCredentialRecord | null>;
  createPageConfiguration(input: {
    metaPageId: string;
    name: string;
    category?: string | null;
    humanAgentEnabled?: boolean;
    conversationStartDate: Date;
    timeZone: string;
    cutoffAt: Date;
    credential: PageCredentialRecord;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<PageConfiguration>;
  updatePageConfiguration(input: {
    id: string;
    name?: string;
    category?: string | null;
    humanAgentEnabled?: boolean;
    conversationStartDate?: Date;
    timeZone?: string;
    cutoffAt?: Date;
    confirmBackfill?: boolean;
    credential?: PageCredentialRecord;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<
    | { status: 'updated'; page: PageConfiguration }
    | { status: 'missing' }
    | { status: 'backfill_confirmation_required' }
    | { status: 'sync_active' }
  >;
  updatePageConnectionCheck(input: {
    id: string;
    isHealthy: boolean;
    name?: string;
    category?: string | null;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<PageConfiguration | null>;
  setPageActive(input: {
    id: string;
    isActive: boolean;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<
    | { status: 'updated'; page: PageConfiguration }
    | { status: 'missing' }
    | { status: 'not_ready' }
  >;
  listPageAgents(pageId: string): Promise<unknown[] | null>;
  upsertConfiguredPage(metaPageId: string): Promise<void>;
  assignAgent(
    input: PageAgentInput,
  ): Promise<'ok' | 'page_missing' | 'agent_missing'>;
  removeAgent(
    input: Omit<PageAgentInput, 'maxActiveConversations'>,
  ): Promise<PageMembershipRemovalResult>;
}

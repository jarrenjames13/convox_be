import type { UserRole } from '@prisma/client';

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

export interface PageAgentInput {
  pageId: string;
  agentId: string;
  maxActiveConversations?: number;
  actorUserId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface PagesRepository {
  listPages(actor: { id: string; role: UserRole }): Promise<PageSummary[]>;
  listPageAgents(pageId: string): Promise<unknown[] | null>;
  upsertConfiguredPage(metaPageId: string): Promise<void>;
  assignAgent(
    input: PageAgentInput,
  ): Promise<'ok' | 'page_missing' | 'agent_missing'>;
  removeAgent(
    input: Omit<PageAgentInput, 'maxActiveConversations'>,
  ): Promise<boolean>;
}

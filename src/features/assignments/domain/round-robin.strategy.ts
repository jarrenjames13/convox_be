import { PresenceStatus } from '@prisma/client';

export interface RoundRobinCandidate {
  agentId: string;
  isActive: boolean;
  isAgent: boolean;
  isPageMember: boolean;
  membershipEnabled: boolean;
  acceptingConversations: boolean;
  presenceStatus: PresenceStatus;
  lastSeenAt: Date | null;
  globalActiveWorkload: number;
  maxGlobalActiveConversations: number;
  pageActiveWorkload: number;
  maxPageActiveConversations: number | null;
}

export interface RoundRobinSelectionOptions {
  now?: Date;
  presenceFreshnessMs?: number;
  excludeAgentId?: string | null;
}

export function selectRoundRobinAgent(
  candidates: readonly RoundRobinCandidate[],
  lastAssignedAgentId: string | null,
  options: RoundRobinSelectionOptions = {},
): RoundRobinCandidate | null {
  if (candidates.length === 0) return null;
  const now = options.now ?? new Date();
  const presenceFreshnessMs = options.presenceFreshnessMs ?? 120_000;
  const ordered = [...candidates].sort((left, right) =>
    left.agentId.localeCompare(right.agentId),
  );
  const start = ordered.findIndex(
    (candidate) => candidate.agentId === lastAssignedAgentId,
  );

  for (let offset = 1; offset <= ordered.length; offset += 1) {
    const candidate = ordered[(start + offset) % ordered.length];
    const eligible =
      candidate.agentId !== options.excludeAgentId &&
      candidate.isActive &&
      candidate.isAgent &&
      candidate.isPageMember &&
      candidate.membershipEnabled &&
      candidate.acceptingConversations &&
      candidate.presenceStatus === PresenceStatus.ONLINE &&
      candidate.lastSeenAt !== null &&
      now.getTime() - candidate.lastSeenAt.getTime() >= 0 &&
      now.getTime() - candidate.lastSeenAt.getTime() <= presenceFreshnessMs &&
      candidate.globalActiveWorkload < candidate.maxGlobalActiveConversations &&
      (candidate.maxPageActiveConversations === null ||
        candidate.pageActiveWorkload < candidate.maxPageActiveConversations);
    if (eligible) return candidate;
  }

  return null;
}

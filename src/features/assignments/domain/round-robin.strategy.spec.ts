import { PresenceStatus } from '@prisma/client';
import {
  RoundRobinCandidate,
  selectRoundRobinAgent,
} from './round-robin.strategy';

const now = new Date('2026-11-27T00:00:00.000Z');

const select = (
  candidates: readonly RoundRobinCandidate[],
  lastAssignedAgentId: string | null,
  options: Parameters<typeof selectRoundRobinAgent>[2] = {},
) =>
  selectRoundRobinAgent(candidates, lastAssignedAgentId, { now, ...options });

const candidate = (
  agentId: string,
  overrides: Partial<RoundRobinCandidate> = {},
): RoundRobinCandidate => ({
  agentId,
  isActive: true,
  isAgent: true,
  isPageMember: true,
  membershipEnabled: true,
  acceptingConversations: true,
  presenceStatus: PresenceStatus.ONLINE,
  lastSeenAt: now,
  globalActiveWorkload: 0,
  maxGlobalActiveConversations: 5,
  pageActiveWorkload: 0,
  maxPageActiveConversations: null,
  ...overrides,
});

describe('selectRoundRobinAgent', () => {
  it('selects in stable round-robin order after the durable cursor', () => {
    const agents = [
      candidate('agent-c'),
      candidate('agent-a'),
      candidate('agent-b'),
    ];
    expect(select(agents, null)?.agentId).toBe('agent-a');
    expect(select(agents, 'agent-a')?.agentId).toBe('agent-b');
    expect(select(agents, 'agent-c')?.agentId).toBe('agent-a');
  });

  it.each([
    ['disabled user', { isActive: false }],
    ['wrong role', { isAgent: false }],
    ['not a Page member', { isPageMember: false }],
    ['disabled Page membership', { membershipEnabled: false }],
    ['not accepting conversations', { acceptingConversations: false }],
    ['not online', { presenceStatus: PresenceStatus.AWAY }],
    ['missing a presence heartbeat', { lastSeenAt: null }],
    [
      'stale presence heartbeat',
      { lastSeenAt: new Date(now.getTime() - 120_001) },
    ],
    [
      'at the global workload limit',
      { globalActiveWorkload: 5, maxGlobalActiveConversations: 5 },
    ],
    [
      'at the Page workload limit',
      { pageActiveWorkload: 3, maxPageActiveConversations: 3 },
    ],
  ])('skips an ineligible candidate (%s)', (_label, override) => {
    const selected = select(
      [candidate('agent-a', override), candidate('agent-b')],
      null,
    );
    expect(selected?.agentId).toBe('agent-b');
  });

  it('returns no agent when all candidates are ineligible', () => {
    expect(
      selectRoundRobinAgent(
        [candidate('agent-a', { acceptingConversations: false })],
        null,
        { now },
      ),
    ).toBeNull();
  });

  it('starts at the first agent if the cursor points to an absent agent', () => {
    expect(
      select([candidate('agent-b'), candidate('agent-a')], 'removed-agent')
        ?.agentId,
    ).toBe('agent-a');
  });

  it('enforces a Page-specific cap in addition to the global cap', () => {
    const selected = select(
      [
        candidate('agent-a', {
          globalActiveWorkload: 4,
          maxGlobalActiveConversations: 5,
          pageActiveWorkload: 0,
          maxPageActiveConversations: 1,
        }),
        candidate('agent-b'),
      ],
      null,
    );
    expect(selected?.agentId).toBe('agent-a');

    const pageLimited = select(
      [
        candidate('agent-a', {
          globalActiveWorkload: 1,
          maxGlobalActiveConversations: 5,
          pageActiveWorkload: 1,
          maxPageActiveConversations: 1,
        }),
        candidate('agent-b'),
      ],
      null,
    );
    expect(pageLimited?.agentId).toBe('agent-b');
  });

  it('skips the excluded owner when selecting a replacement', () => {
    expect(
      select([candidate('agent-a'), candidate('agent-b')], null, {
        excludeAgentId: 'agent-a',
      })?.agentId,
    ).toBe('agent-b');
  });
});

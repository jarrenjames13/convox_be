import {
  ConversationStatus,
  UserRole,
} from '../../../core/common/domain-types';

export const CONVERSATION_OUTCOMES = [
  'Enrolled',
  'Not interested',
  'No response',
  'Wrong inquiry',
  'Handed off',
  'Other',
] as const;

export type ConversationOutcome = (typeof CONVERSATION_OUTCOMES)[number];

export function canTransitionConversationStatus(
  current: ConversationStatus,
  next: ConversationStatus,
  role: UserRole,
): boolean {
  if (current === next) return true;
  if (current === ConversationStatus.RESOLVED) {
    return (
      role !== UserRole.AGENT &&
      (next === ConversationStatus.CLOSED ||
        next === ConversationStatus.UNASSIGNED)
    );
  }
  if (current === ConversationStatus.CLOSED) {
    return role !== UserRole.AGENT && next === ConversationStatus.UNASSIGNED;
  }

  const transitions: Partial<
    Record<ConversationStatus, readonly ConversationStatus[]>
  > = {
    [ConversationStatus.ASSIGNED]: [
      ConversationStatus.IN_PROGRESS,
      ConversationStatus.WAITING_CUSTOMER,
      ConversationStatus.RESOLVED,
    ],
    [ConversationStatus.IN_PROGRESS]: [
      ConversationStatus.WAITING_CUSTOMER,
      ConversationStatus.RESOLVED,
    ],
    [ConversationStatus.WAITING_CUSTOMER]: [
      ConversationStatus.IN_PROGRESS,
      ConversationStatus.RESOLVED,
    ],
  };
  return transitions[current]?.includes(next) ?? false;
}

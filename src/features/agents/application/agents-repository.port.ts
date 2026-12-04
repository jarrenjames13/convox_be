import type { PresenceStatus, UserRole } from '@prisma/client';
import type { AssignmentChangeEvent } from '../../assignments/application/assignment-repository.port';

export const AGENTS_REPOSITORY = Symbol('AGENTS_REPOSITORY');

export interface CreateAgentInput {
  username: string;
  passwordHash: string;
  maxActiveConversations: number;
  actorUserId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface UpdateAgentInput {
  id: string;
  firstName?: string;
  lastName?: string | null;
  fullName?: string;
  maxActiveConversations?: number;
  actorUserId: string;
  ipAddress?: string;
  userAgent?: string;
}

export interface AgentView {
  userId: string;
  presenceStatus: PresenceStatus;
  acceptingConversations: boolean;
  maxActiveConversations: number;
  lastSeenAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user: {
    id: string;
    username: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
    fullName: string | null;
    preferredName: string | null;
    role: UserRole;
    isActive: boolean;
    mustChangePassword: boolean;
    lastLoginAt: Date | null;
    lastActivityAt: Date | null;
  };
}

export interface AgentRepository {
  list(): Promise<AgentView[]>;
  findById(id: string): Promise<AgentView | null>;
  create(input: CreateAgentInput): Promise<AgentView>;
  update(input: UpdateAgentInput): Promise<AgentView | null>;
  setActive(input: {
    id: string;
    isActive: boolean;
    deleteAccount?: boolean;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{ agent: AgentView | null; changes: AssignmentChangeEvent[] }>;
  setPresence(input: {
    id: string;
    presenceStatus: PresenceStatus;
    acceptingConversations: boolean;
  }): Promise<AgentView | null>;
}

import { Injectable } from '@nestjs/common';
import { PresenceStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../../core/database/prisma.service';
import { insertRealtimeOutboxEvent } from '../../../../core/realtime/realtime-outbox.helper';
import type { AgentView } from '../../application/agents-repository.port';
import { PrismaAssignmentRepository } from '../../../assignments/infrastructure/persistence/prisma-assignment.repository';
import {
  AgentRepository,
  CreateAgentInput,
  UpdateAgentInput,
} from '../../application/agents-repository.port';

const safeAgentSelection = {
  userId: true,
  presenceStatus: true,
  acceptingConversations: true,
  maxActiveConversations: true,
  lastSeenAt: true,
  createdAt: true,
  updatedAt: true,
  user: {
    select: {
      id: true,
      username: true,
      email: true,
      firstName: true,
      lastName: true,
      fullName: true,
      preferredName: true,
      role: true,
      isActive: true,
      mustChangePassword: true,
    },
  },
} satisfies Prisma.AgentProfileSelect;

@Injectable()
export class PrismaAgentsRepository implements AgentRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignments: PrismaAssignmentRepository,
  ) {}

  list(): Promise<AgentView[]> {
    return this.prisma.agentProfile.findMany({
      where: { user: { role: 'AGENT' } },
      select: safeAgentSelection,
      orderBy: { user: { fullName: 'asc' } },
    });
  }

  findById(id: string): Promise<AgentView | null> {
    return this.prisma.agentProfile.findUnique({
      where: { userId: id, user: { role: 'AGENT' } },
      select: safeAgentSelection,
    });
  }

  create(input: CreateAgentInput): Promise<AgentView> {
    return this.prisma.$transaction(async (transaction) => {
      const user = await transaction.user.create({
        data: {
          username: input.username,
          email: null,
          passwordHash: input.passwordHash,
          firstName: null,
          lastName: null,
          fullName: null,
          preferredName: null,
          role: 'AGENT',
          mustChangePassword: true,
          agentProfile: {
            create: { maxActiveConversations: input.maxActiveConversations },
          },
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'agent.created',
          resourceType: 'agent',
          resourceId: user.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
          metadata: { email: user.email } satisfies Prisma.InputJsonValue,
        },
      });
      return transaction.agentProfile.findUniqueOrThrow({
        where: { userId: user.id },
        select: safeAgentSelection,
      });
    });
  }

  update(input: UpdateAgentInput): Promise<AgentView | null> {
    return this.prisma.$transaction(async (transaction) => {
      const profile = await transaction.agentProfile.findUnique({
        where: { userId: input.id, user: { role: 'AGENT' } },
      });
      if (!profile) return null;
      await transaction.user.update({
        where: { id: input.id },
        data: {
          firstName: input.firstName,
          lastName: input.lastName,
          fullName: input.fullName,
        },
      });
      if (input.maxActiveConversations !== undefined) {
        await transaction.agentProfile.update({
          where: { userId: input.id },
          data: { maxActiveConversations: input.maxActiveConversations },
        });
      }
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: 'agent.updated',
          resourceType: 'agent',
          resourceId: input.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
        },
      });
      return transaction.agentProfile.findUniqueOrThrow({
        where: { userId: input.id },
        select: safeAgentSelection,
      });
    });
  }

  setActive(input: {
    id: string;
    isActive: boolean;
    actorUserId: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<{
    agent: AgentView | null;
    changes: import('../../../assignments/application/assignment-repository.port').AssignmentChangeEvent[];
  }> {
    return this.prisma.$transaction(async (transaction) => {
      const profile = await transaction.agentProfile.findUnique({
        where: { userId: input.id, user: { role: 'AGENT' } },
      });
      if (!profile) return { agent: null, changes: [] };
      let changes: import('../../../assignments/application/assignment-repository.port').AssignmentChangeEvent[] =
        [];
      if (!input.isActive) {
        const memberships = await transaction.pageAgent.findMany({
          where: { agentId: input.id },
          select: { pageId: true },
          orderBy: { pageId: 'asc' },
        });
        for (const { pageId } of memberships) {
          await transaction.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM facebook_pages WHERE id = ${pageId}::uuid FOR UPDATE
          `;
        }
        changes = await this.assignments.revokeAgentInTransaction(
          transaction,
          input.id,
        );
      }
      await transaction.user.update({
        where: { id: input.id },
        data: {
          isActive: input.isActive,
          sessionVersion: input.isActive ? undefined : { increment: 1 },
        },
      });
      if (!input.isActive) {
        await transaction.refreshToken.updateMany({
          where: { userId: input.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await transaction.agentProfile.update({
          where: { userId: input.id },
          data: {
            presenceStatus: PresenceStatus.OFFLINE,
            acceptingConversations: false,
          },
        });
      }
      await transaction.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          action: input.isActive ? 'agent.enabled' : 'agent.disabled',
          resourceType: 'agent',
          resourceId: input.id,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent,
        },
      });
      const agent = await transaction.agentProfile.findUniqueOrThrow({
        where: { userId: input.id },
        select: safeAgentSelection,
      });
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'agent.presence_changed',
        conversationId: null,
        payload: {
          agentId: agent.userId,
          presenceStatus: agent.presenceStatus,
          acceptingConversations: agent.acceptingConversations,
        },
      });
      return { agent, changes };
    });
  }

  setPresence(input: {
    id: string;
    presenceStatus: PresenceStatus;
    acceptingConversations: boolean;
  }): Promise<AgentView | null> {
    return this.prisma.$transaction(async (transaction) => {
      const user = await transaction.user.findUnique({
        where: { id: input.id },
        select: { isActive: true, role: true },
      });
      if (!user || user.role !== 'AGENT' || !user.isActive) return null;
      await transaction.agentProfile.update({
        where: { userId: input.id },
        data: {
          presenceStatus: input.presenceStatus,
          acceptingConversations: input.acceptingConversations,
          lastSeenAt: new Date(),
        },
      });
      const agent = await transaction.agentProfile.findUniqueOrThrow({
        where: { userId: input.id },
        select: safeAgentSelection,
      });
      await insertRealtimeOutboxEvent(transaction, {
        eventName: 'agent.presence_changed',
        conversationId: null,
        payload: {
          agentId: agent.userId,
          presenceStatus: agent.presenceStatus,
          acceptingConversations: agent.acceptingConversations,
        },
      });
      return agent;
    });
  }
}

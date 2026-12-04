import { ForbiddenException } from '@nestjs/common';
import {
  BadRequestException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { PresenceStatus } from '@prisma/client';
import * as argon2 from 'argon2';
import { AssignmentsService } from '../../assignments/application/assignments.service';
import { ApplicationException } from '../../../core/common/application.exception';
import { REALTIME_PUBLISHER } from '../../../core/realtime/realtime-publisher.port';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.port';
import {
  composeFullName,
  splitFullName,
} from '../../../core/common/user-name.util';
import { generateTemporaryPassword } from '../../../core/security/generated-password';
import { AGENTS_REPOSITORY } from './agents-repository.port';
import type {
  AgentRepository,
  CreateAgentInput,
  UpdateAgentInput,
} from './agents-repository.port';

@Injectable()
export class AgentsService {
  constructor(
    @Inject(AGENTS_REPOSITORY) private readonly repository: AgentRepository,
    private readonly assignments: AssignmentsService,
    @Inject(REALTIME_PUBLISHER) private readonly realtime: RealtimePublisher,
  ) {}

  list() {
    return this.repository.list();
  }

  async get(id: string) {
    const agent = await this.repository.findById(id);
    if (!agent)
      throw new ApplicationException(
        'AGENT_NOT_FOUND',
        'Agent not found.',
        HttpStatus.NOT_FOUND,
      );
    return agent;
  }

  async create(input: Omit<CreateAgentInput, 'passwordHash'>) {
    const temporaryPassword = generateTemporaryPassword();
    try {
      const agent = await this.repository.create({
        ...input,
        passwordHash: await argon2.hash(temporaryPassword),
      });
      return {
        agent,
        credentials: { username: agent.user.username, temporaryPassword },
      };
    } catch (error) {
      if (isUniqueConstraint(error)) {
        throw new ApplicationException(
          'USERNAME_ALREADY_EXISTS',
          'An account with this username already exists.',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
  }

  async update(input: UpdateAgentInput) {
    const agent = await this.repository.update({
      ...input,
      ...updatedName(input),
    });
    if (!agent)
      throw new ApplicationException(
        'AGENT_NOT_FOUND',
        'Agent not found.',
        HttpStatus.NOT_FOUND,
      );
    if (input.maxActiveConversations !== undefined) {
      await this.assignments.recoverAgentBacklogs(input.id);
    }
    return agent;
  }

  async setActive(input: Parameters<AgentRepository['setActive']>[0]) {
    if (!input.isActive && input.id === input.actorUserId)
      throw new ForbiddenException('You cannot disable your own account.');
    const { agent } = await this.repository.setActive(input);
    if (!agent)
      throw new ApplicationException(
        'AGENT_NOT_FOUND',
        'Agent not found.',
        HttpStatus.NOT_FOUND,
      );
    await this.realtime.wakeOutboxRelay?.();
    if (!input.isActive) await this.assignments.recoverAllPageBacklogs();
    return agent;
  }

  async setPresence(input: {
    id: string;
    presenceStatus: PresenceStatus;
    acceptingConversations: boolean;
  }) {
    const agent = await this.repository.setPresence(input);
    if (!agent) {
      throw new ApplicationException(
        'AGENT_NOT_FOUND',
        'Active agent profile not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    await this.realtime.wakeOutboxRelay?.();
    await this.assignments.recoverAgentBacklogs(input.id);
    return agent;
  }
}

function updatedName(input: UpdateAgentInput): {
  firstName?: string;
  lastName?: string | null;
  fullName?: string;
} {
  if (input.firstName !== undefined || input.lastName !== undefined) {
    const firstName = input.firstName?.trim() ?? '';
    const lastName = input.lastName?.trim() ?? '';
    const fullName = composeFullName(firstName, lastName);
    if (!firstName || !lastName || !fullName || fullName.length > 160) {
      throw new BadRequestException(
        'First and last name are required and must fit within 160 characters.',
      );
    }
    return { firstName, lastName, fullName };
  }
  if (input.fullName !== undefined) {
    const names = splitFullName(input.fullName);
    if (!names.firstName || !names.fullName || names.fullName.length > 160) {
      throw new BadRequestException('A valid name is required.');
    }
    return {
      firstName: names.firstName,
      lastName: names.lastName,
      fullName: names.fullName,
    };
  }
  return {};
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

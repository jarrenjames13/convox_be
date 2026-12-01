import { HttpStatus, Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ApplicationException } from '../../../core/common/application.exception';
import { PrismaService } from '../../../core/database/prisma.service';
import type { AuthenticatedUser } from '../../../core/security/current-user.decorator';
import {
  Permission,
  ROLE_PERMISSIONS,
} from '../../../core/security/permissions';
import type {
  CreateQuickReplyDto,
  UpdateQuickReplyDto,
} from '../presentation/http/quick-replies.dto';

const QUICK_REPLY_RESOURCE = 'page_quick_reply';

@Injectable()
export class QuickRepliesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(pageId: string, user: AuthenticatedUser) {
    await this.assertCanReadPage(pageId, user);
    const canManage = ROLE_PERMISSIONS[user.role].has(Permission.PagesManage);
    const rows = await this.prisma.pageQuickReply.findMany({
      where: {
        pageId,
        ...(canManage ? {} : { isEnabled: true }),
      },
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    });
    return { items: rows };
  }

  async create(
    pageId: string,
    input: CreateQuickReplyDto,
    actor: AuthenticatedUser,
    requestInfo: RequestInfo,
  ) {
    await this.assertPageExists(pageId);
    return this.prisma.$transaction(async (transaction) => {
      const quickReply = await transaction.pageQuickReply.create({
        data: {
          pageId,
          title: input.title,
          content: input.content,
          createdByUserId: actor.id,
          updatedByUserId: actor.id,
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.id,
          action: 'page.quick_reply.created',
          resourceType: QUICK_REPLY_RESOURCE,
          resourceId: quickReply.id,
          metadata: { pageId, isEnabled: true },
          ipAddress: requestInfo.ipAddress ?? null,
          userAgent: requestInfo.userAgent ?? null,
        },
      });
      return quickReply;
    });
  }

  async update(
    pageId: string,
    quickReplyId: string,
    input: UpdateQuickReplyDto,
    actor: AuthenticatedUser,
    requestInfo: RequestInfo,
  ) {
    if (
      input.title === undefined &&
      input.content === undefined &&
      input.isEnabled === undefined
    ) {
      throw new ApplicationException(
        'QUICK_REPLY_UPDATE_EMPTY',
        'At least one quick reply field must be provided.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return this.prisma.$transaction(async (transaction) => {
      const current = await transaction.pageQuickReply.findFirst({
        where: { id: quickReplyId, pageId },
      });
      if (!current) throw quickReplyNotFound();
      const quickReply = await transaction.pageQuickReply.update({
        where: { id: quickReplyId },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.content !== undefined ? { content: input.content } : {}),
          ...(input.isEnabled !== undefined
            ? { isEnabled: input.isEnabled }
            : {}),
          updatedByUserId: actor.id,
        },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.id,
          action: 'page.quick_reply.updated',
          resourceType: QUICK_REPLY_RESOURCE,
          resourceId: quickReply.id,
          metadata: { pageId, isEnabled: quickReply.isEnabled },
          ipAddress: requestInfo.ipAddress ?? null,
          userAgent: requestInfo.userAgent ?? null,
        },
      });
      return quickReply;
    });
  }

  async disable(
    pageId: string,
    quickReplyId: string,
    actor: AuthenticatedUser,
    requestInfo: RequestInfo,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      const current = await transaction.pageQuickReply.findFirst({
        where: { id: quickReplyId, pageId },
      });
      if (!current) throw quickReplyNotFound();
      if (!current.isEnabled) return current;
      const quickReply = await transaction.pageQuickReply.update({
        where: { id: quickReplyId },
        data: { isEnabled: false, updatedByUserId: actor.id },
      });
      await transaction.auditLog.create({
        data: {
          actorUserId: actor.id,
          action: 'page.quick_reply.disabled',
          resourceType: QUICK_REPLY_RESOURCE,
          resourceId: quickReply.id,
          metadata: { pageId, isEnabled: false },
          ipAddress: requestInfo.ipAddress ?? null,
          userAgent: requestInfo.userAgent ?? null,
        },
      });
      return quickReply;
    });
  }

  private async assertCanReadPage(pageId: string, user: AuthenticatedUser) {
    const page = await this.prisma.facebookPage.findUnique({
      where: { id: pageId },
      select: { id: true, isActive: true },
    });
    if (!page) throw pageNotFound();

    if (ROLE_PERMISSIONS[user.role].has(Permission.PagesManage)) return;
    if (user.role !== UserRole.AGENT || !page.isActive) throw pageNotFound();

    const membership = await this.prisma.pageAgent.findUnique({
      where: {
        pageId_agentId: { pageId, agentId: user.id },
      },
      select: { isEnabled: true },
    });
    if (!membership?.isEnabled) throw pageNotFound();
  }

  private async assertPageExists(pageId: string) {
    const page = await this.prisma.facebookPage.findUnique({
      where: { id: pageId },
      select: { id: true },
    });
    if (!page) throw pageNotFound();
  }
}

type RequestInfo = { ipAddress?: string; userAgent?: string };

function pageNotFound() {
  return new ApplicationException(
    'FACEBOOK_PAGE_NOT_FOUND',
    'Facebook Page not found.',
    HttpStatus.NOT_FOUND,
  );
}

function quickReplyNotFound() {
  return new ApplicationException(
    'QUICK_REPLY_NOT_FOUND',
    'Quick reply not found for this Page.',
    HttpStatus.NOT_FOUND,
  );
}

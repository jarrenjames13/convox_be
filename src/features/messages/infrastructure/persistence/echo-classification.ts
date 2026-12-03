import { Prisma } from '@prisma/client';
import { classifyEchoMessage } from '../../domain/classify-echo-message';
import { replyOrigin } from '../../domain/reply-origin';

type MessageReader = Pick<Prisma.TransactionClient, 'message'>;

export async function classifyStoredEcho(
  prisma: MessageReader,
  conversationId: string,
  message: { sentAt: Date; content: string | null; metadata: Prisma.JsonValue },
  cutoffAt: Date | null = null,
) {
  if (replyOrigin({ ...message, senderType: 'PAGE' }) === 'system') return null;
  const inbound = {
    conversationId,
    direction: 'INBOUND',
    NOT: [
      {
        content: {
          startsWith: 'Ginawa ng Facebook ang chat na ito',
          mode: 'insensitive',
        },
      },
      {
        content: {
          startsWith: 'Facebook created this chat because',
          mode: 'insensitive',
        },
      },
      {
        content: {
          startsWith: 'Facebook started this conversation because',
          mode: 'insensitive',
        },
      },
    ],
  } satisfies Prisma.MessageWhereInput;
  const select = { sentAt: true, content: true } as const;
  const [firstInboundText, precedingInbound, precedingSystem] =
    await Promise.all([
      prisma.message.findFirst({
        where: {
          ...inbound,
          content: { not: '' },
          ...(cutoffAt && { sentAt: { gte: cutoffAt } }),
        },
        orderBy: { sentAt: 'asc' },
        select,
      }),
      prisma.message.findFirst({
        where: {
          ...inbound,
          sentAt: { lte: message.sentAt, ...(cutoffAt && { gte: cutoffAt }) },
        },
        orderBy: { sentAt: 'desc' },
        select,
      }),
      prisma.message.findFirst({
        where: {
          conversationId,
          senderType: 'PAGE',
          sentAt: { lte: message.sentAt, ...(cutoffAt && { gte: cutoffAt }) },
          OR: [
            { content: { contains: 'replied to an ad', mode: 'insensitive' } },
            {
              content: { contains: 'replied to your ad', mode: 'insensitive' },
            },
            {
              content: {
                contains: 'assigned this conversation',
                mode: 'insensitive',
              },
            },
            {
              content: { startsWith: 'lead stage set to', mode: 'insensitive' },
            },
          ],
        },
        orderBy: { sentAt: 'desc' },
        select,
      }),
    ]);
  const rule = classifyEchoMessage(message, {
    firstInboundText,
    precedingInbound,
    precedingSystem,
  });
  return (
    rule && {
      replyOrigin: rule.verdict,
      classificationSource: 'rule',
      classificationReasons: rule.reasons,
      confidence: rule.confidence,
      features: {
        sinceFirstTextMs: firstInboundText
          ? message.sentAt.getTime() - firstInboundText.sentAt.getTime()
          : null,
        sincePreviousInboundMs: precedingInbound
          ? message.sentAt.getTime() - precedingInbound.sentAt.getTime()
          : null,
        sincePreviousSystemMs: precedingSystem
          ? message.sentAt.getTime() - precedingSystem.sentAt.getTime()
          : null,
      },
      classifiedAt: new Date().toISOString(),
    }
  );
}

// Resolve historical sidebar previews in one query. Stored decisions take precedence.
export async function classifyEchoPreviews(
  prisma: Pick<Prisma.TransactionClient, '$queryRaw'>,
  messages: Array<{
    id: string;
    sentAt: Date;
    content: string | null;
    metadata: Prisma.JsonValue;
    replyClassification: Prisma.JsonValue;
  }>,
): Promise<Set<string>> {
  const automated = new Set<string>();
  const pending = messages.filter((message) => {
    const stored = message.replyClassification;
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      if (stored.replyOrigin === 'automated') {
        automated.add(message.id);
        return false;
      }
      if (stored.classificationSource === 'agent') return false;
    }
    return replyOrigin({ ...message, senderType: 'PAGE' }) === 'unverified';
  });
  if (!pending.length) return automated;
  const contexts = await prisma.$queryRaw<
    Array<{
      id: string;
      firstAt: Date | null;
      inboundAt: Date | null;
      systemAt: Date | null;
      systemText: string | null;
    }>
  >`
    SELECT m.id, first_text.sent_at AS "firstAt", inbound.sent_at AS "inboundAt",
      note.sent_at AS "systemAt", note.content AS "systemText"
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    JOIN facebook_pages p ON p.id = c.page_id
    LEFT JOIN LATERAL (
      SELECT i.sent_at FROM messages i
      WHERE i.conversation_id = c.id AND i.direction = 'INBOUND'
        AND (p.cutoff_at IS NULL OR i.sent_at >= p.cutoff_at)
        AND i.content <> ''
        AND i.content !~* '^(Ginawa ng Facebook ang chat na ito|Facebook created this chat because|Facebook started this conversation because)'
      ORDER BY i.sent_at ASC, i.id ASC LIMIT 1
    ) first_text ON TRUE
    LEFT JOIN LATERAL (
      SELECT i.sent_at FROM messages i
      WHERE i.conversation_id = c.id AND i.direction = 'INBOUND'
        AND i.sent_at <= m.sent_at AND (p.cutoff_at IS NULL OR i.sent_at >= p.cutoff_at)
        AND COALESCE(i.content, '') !~* '^(Ginawa ng Facebook ang chat na ito|Facebook created this chat because|Facebook started this conversation because)'
      ORDER BY i.sent_at DESC, i.id DESC LIMIT 1
    ) inbound ON TRUE
    LEFT JOIN LATERAL (
      SELECT n.sent_at, n.content FROM messages n
      WHERE n.conversation_id = c.id AND n.sender_type = 'PAGE'
        AND n.sent_at <= m.sent_at AND (p.cutoff_at IS NULL OR n.sent_at >= p.cutoff_at)
        AND n.content ~* '(replied to (an|your) ad|assigned this conversation|^lead stage set to)'
      ORDER BY n.sent_at DESC, n.id DESC LIMIT 1
    ) note ON TRUE
    WHERE m.id IN (${Prisma.join(pending.map(({ id }) => Prisma.sql`${id}::uuid`))})
  `;
  const byId = new Map(contexts.map((context) => [context.id, context]));
  for (const message of pending) {
    const context = byId.get(message.id);
    if (
      context &&
      classifyEchoMessage(message, {
        firstInboundText: { sentAt: context.firstAt },
        precedingInbound: { sentAt: context.inboundAt },
        precedingSystem: {
          sentAt: context.systemAt,
          content: context.systemText,
        },
      })?.verdict === 'automated'
    )
      automated.add(message.id);
  }
  return automated;
}

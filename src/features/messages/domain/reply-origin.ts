import { Prisma } from '@prisma/client';

export type ReplyOrigin =
  'customer' | 'human' | 'automated' | 'system' | 'unverified';

type MessageEvidence = {
  senderType: 'CUSTOMER' | 'AGENT' | 'PAGE';
  content: string | null;
  metadata: Prisma.JsonValue;
};

const AI_START = 'your ai agent will respond';
const AI_END = 'you took over this chat';
function normalize(content: string | null) {
  return (content ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function object(value: Prisma.JsonValue | undefined): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

export function replyOrigin(message: MessageEvidence): ReplyOrigin {
  const text = normalize(message.content);
  const metadata = object(message.metadata);
  const tags = Array.isArray(metadata.tags)
    ? metadata.tags
    : object(metadata.tags).data;
  const hasTag = (name: string) =>
    Array.isArray(tags) &&
    tags.some((tag) => tag === name || object(tag).name === name);
  if (
    hasTag('admin_text') ||
    (hasTag('source:pages:private_reply') &&
      /^(?:ginawa ng facebook ang chat na ito dahil nag-comment|facebook (?:created|started) this (?:chat|conversation) because)/i.test(
        text,
      ))
  )
    return 'system';
  if (message.senderType === 'CUSTOMER') return 'customer';
  if (message.senderType === 'AGENT') return 'human';
  if (
    text.includes(AI_START) ||
    text.includes(AI_END) ||
    /^(?:lead stage (?:was )?set to .+|.+ assigned this conversation to .+|this chat was assigned to .+|.+ replied to (?:(?:an|your) ad|(?:a|your) post)[.!]?)$/i.test(
      text,
    )
  )
    return 'system';
  if (metadata.convoxHumanReplyConfirmed === true) return 'human';
  return 'unverified';
}

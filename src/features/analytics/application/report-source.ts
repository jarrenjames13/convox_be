export const PAGE_REPLY_SOURCE_METADATA = {
  verifiedHuman: 'verifiedHumanReply',
  automated: 'automated',
  classification: 'classification',
} as const;

export type PageReplySource = 'VERIFIED_HUMAN' | 'AUTOMATED' | 'UNKNOWN';

export function classifyPageReplySource(metadata: unknown): PageReplySource {
  if (!isRecord(metadata)) return 'UNKNOWN';
  const classification = metadata[PAGE_REPLY_SOURCE_METADATA.classification];
  if (
    isTrue(metadata[PAGE_REPLY_SOURCE_METADATA.automated]) ||
    (typeof classification === 'string' &&
      classification.toUpperCase() === 'AUTOMATED')
  ) {
    return 'AUTOMATED';
  }
  if (isTrue(metadata[PAGE_REPLY_SOURCE_METADATA.verifiedHuman])) {
    return 'VERIFIED_HUMAN';
  }
  return 'UNKNOWN';
}

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

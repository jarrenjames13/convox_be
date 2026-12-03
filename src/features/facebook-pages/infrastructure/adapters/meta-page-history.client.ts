import axios from 'axios';
import { Injectable } from '@nestjs/common';

export interface ListMetaPageHistoryInput {
  metaPageId: string;
  accessToken: string;
  graphApiVersion: string;
  after?: string;
}

export interface ListMetaConversationMessagesInput {
  conversationId: string;
  accessToken: string;
  graphApiVersion: string;
  after?: string;
}

export interface MetaPageHistoryPage {
  items: Record<string, unknown>[];
  nextCursor: string | null;
}

export type MetaPageHistoryFailureKind =
  'invalid_request' | 'malformed_response' | 'graph' | 'http' | 'network';

/** A provider failure that deliberately excludes Graph's response body. */
export class MetaPageHistoryError extends Error {
  readonly graphCode: number | null;
  readonly httpStatus: number | null;
  readonly isRateLimited: boolean;
  readonly isCursorInvalid: boolean;
  readonly retryAfterMs: number | null;
  readonly isTransient: boolean;
  readonly failureKind: MetaPageHistoryFailureKind;

  constructor(input: {
    failureKind: MetaPageHistoryFailureKind;
    graphCode?: number | null;
    httpStatus?: number | null;
    isRateLimited?: boolean;
    isCursorInvalid?: boolean;
    retryAfterMs?: number | null;
    isTransient?: boolean;
  }) {
    super('Meta Page history request failed.');
    this.name = 'MetaPageHistoryError';
    this.failureKind = input.failureKind;
    this.graphCode = input.graphCode ?? null;
    this.httpStatus = input.httpStatus ?? null;
    this.isRateLimited = input.isRateLimited ?? false;
    this.isCursorInvalid = input.isCursorInvalid ?? false;
    this.retryAfterMs = input.retryAfterMs ?? null;
    this.isTransient = input.isTransient ?? false;
  }
}

const CONVERSATION_FIELDS = 'id,updated_time,participants{id,name}';
const MESSAGE_FIELDS =
  'id,created_time,from,to,message,attachments{id,mime_type,name,size,image_data,file_url,video_data},sticker,tags';
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80006]);
const GRAPH_REQUEST_TIMEOUT_MS = 10_000;
const GRAPH_VERSION_PATTERN = /^v\d{1,3}\.\d{1,2}$/;

/** Transport-only adapter for reading Page-scoped Messenger history. */
@Injectable()
export class MetaPageHistoryClient {
  async listConversations(
    input: ListMetaPageHistoryInput,
  ): Promise<MetaPageHistoryPage> {
    validateInput(
      input.metaPageId,
      input.accessToken,
      input.graphApiVersion,
      input.after,
    );
    return this.getConnection(
      `${graphBase(input.graphApiVersion)}/${encodeURIComponent(input.metaPageId)}/conversations`,
      input.accessToken,
      {
        platform: 'MESSENGER',
        fields: CONVERSATION_FIELDS,
        limit: 50,
        ...(input.after !== undefined ? { after: input.after } : {}),
      },
      input.after !== undefined,
    );
  }

  async listMessages(
    input: ListMetaConversationMessagesInput,
  ): Promise<MetaPageHistoryPage> {
    validateInput(
      input.conversationId,
      input.accessToken,
      input.graphApiVersion,
      input.after,
    );
    return this.getConnection(
      `${graphBase(input.graphApiVersion)}/${encodeURIComponent(input.conversationId)}/messages`,
      input.accessToken,
      {
        fields: MESSAGE_FIELDS,
        limit: 100,
        ...(input.after !== undefined ? { after: input.after } : {}),
      },
      input.after !== undefined,
    );
  }

  private async getConnection(
    url: string,
    accessToken: string,
    params: Record<string, string | number>,
    hasCursor: boolean,
  ): Promise<MetaPageHistoryPage> {
    try {
      const response = await axios.get<unknown>(url, {
        params,
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: GRAPH_REQUEST_TIMEOUT_MS,
      });
      const graphError = parseGraphError(response.data);
      if (graphError) {
        const rateLimited =
          RATE_LIMIT_CODES.has(graphError.code ?? -1) ||
          response.status === 429;
        throw new MetaPageHistoryError({
          failureKind: 'graph',
          graphCode: graphError.code,
          httpStatus: response.status,
          isRateLimited: rateLimited,
          isCursorInvalid: hasCursor && graphError.code === 100,
          retryAfterMs: parseRetryAfter(response.headers),
          isTransient: rateLimited || isTransientStatus(response.status),
        });
      }
      return parseConnection(response.data, response.status);
    } catch (error) {
      if (error instanceof MetaPageHistoryError) throw error;

      if (axios.isAxiosError(error)) {
        const response = error.response;
        const graphError = parseGraphError(response?.data);
        const httpStatus = response?.status ?? null;
        const rateLimited =
          httpStatus === 429 || RATE_LIMIT_CODES.has(graphError?.code ?? -1);
        throw new MetaPageHistoryError({
          failureKind: graphError ? 'graph' : response ? 'http' : 'network',
          graphCode: graphError?.code,
          httpStatus,
          isRateLimited: rateLimited,
          isCursorInvalid: hasCursor && graphError?.code === 100,
          retryAfterMs: parseRetryAfter(response?.headers),
          isTransient: rateLimited || isTransientStatus(httpStatus),
        });
      }

      throw new MetaPageHistoryError({
        failureKind: 'network',
        isTransient: true,
      });
    }
  }
}

function validateInput(
  identifier: string,
  accessToken: string,
  graphApiVersion: string,
  after?: string,
): void {
  if (
    !identifier.trim() ||
    !accessToken.trim() ||
    !GRAPH_VERSION_PATTERN.test(graphApiVersion) ||
    (after !== undefined && !after.trim())
  ) {
    throw new MetaPageHistoryError({ failureKind: 'invalid_request' });
  }
}

function graphBase(version: string): string {
  if (!GRAPH_VERSION_PATTERN.test(version)) {
    throw new MetaPageHistoryError({ failureKind: 'invalid_request' });
  }
  return `https://graph.facebook.com/${version}`;
}

function parseConnection(
  payload: unknown,
  httpStatus?: number,
): MetaPageHistoryPage {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw malformedResponse(httpStatus);
  }

  const items: Record<string, unknown>[] = [];
  for (const item of payload.data) {
    if (!isRecord(item)) throw malformedResponse(httpStatus);
    items.push(item);
  }

  if (payload.paging === undefined || payload.paging === null) {
    return { items, nextCursor: null };
  }
  if (!isRecord(payload.paging)) throw malformedResponse(httpStatus);

  const next = payload.paging.next;
  if (next === undefined || next === null || next === '') {
    return { items, nextCursor: null };
  }
  if (typeof next !== 'string') throw malformedResponse(httpStatus);

  const cursors = payload.paging.cursors;
  if (
    !isRecord(cursors) ||
    typeof cursors.after !== 'string' ||
    !cursors.after
  ) {
    throw malformedResponse(httpStatus);
  }
  return { items, nextCursor: cursors.after };
}

function parseGraphError(payload: unknown): { code: number | null } | null {
  if (!isRecord(payload) || !isRecord(payload.error)) return null;
  const code = payload.error.code;
  return {
    code: typeof code === 'number' && Number.isFinite(code) ? code : null,
  };
}

function malformedResponse(httpStatus?: number): MetaPageHistoryError {
  return new MetaPageHistoryError({
    failureKind: 'malformed_response',
    httpStatus: httpStatus ?? null,
  });
}

function parseRetryAfter(headers: unknown): number | null {
  if (!isRecord(headers)) return null;
  const value = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === 'retry-after',
  )?.[1];
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.ceil(seconds * 1000);

  const timestamp = Date.parse(raw);
  return Number.isNaN(timestamp) ? null : Math.max(0, timestamp - Date.now());
}

function isTransientStatus(status: number | null | undefined): boolean {
  return (
    status === undefined ||
    status === null ||
    status === 408 ||
    status === 425 ||
    status >= 500
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { createHmac } from 'node:crypto';
import {
  MetaWebhookService,
  normalizeMetaPayload,
} from './meta-webhook.service';

describe('MetaWebhookService', () => {
  it('verifies x-hub-signature-256 against the raw request body', () => {
    const body = Buffer.from('{"object":"page"}');
    const secret = 'test-meta-app-secret';
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const service = createService({ META_APP_SECRET: secret });

    expect(() => service.verifySignature(signature, body)).not.toThrow();
    expect(() => service.verifySignature('sha256=invalid', body)).toThrow(
      'Facebook webhook signature is invalid.',
    );
  });

  it('normalizes inbound and Page echo messages and removes same-request duplicates', () => {
    const messages = normalizeMetaPayload({
      object: 'page',
      entry: [
        {
          id: 'page-1',
          messaging: [
            {
              sender: { id: 'customer-1' },
              timestamp: 1_760_000_000_000,
              message: { mid: 'mid-1', text: 'Hi' },
            },
            {
              sender: { id: 'page-1' },
              recipient: { id: 'customer-1' },
              timestamp: 1_760_000_000_001,
              message: {
                mid: 'echo-1',
                text: 'Hi',
                is_echo: true,
                app_id: 123456789,
              },
            },
            {
              sender: { id: 'customer-1' },
              timestamp: 1_760_000_000_000,
              message: { mid: 'mid-1', text: 'Hi' },
            },
          ],
        },
      ],
    });

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      pageMetaId: 'page-1',
      senderPsid: 'customer-1',
      metaMessageId: 'mid-1',
      content: 'Hi',
      messageType: 'TEXT',
    });
    expect(messages[0].timestamp).toBe(
      new Date(1_760_000_000_000).toISOString(),
    );
    expect(messages[1]).toMatchObject({
      pageMetaId: 'page-1',
      senderPsid: 'customer-1',
      metaMessageId: 'echo-1',
      direction: 'OUTBOUND',
      senderType: 'PAGE',
      isMetaEcho: true,
      metaAppId: '123456789',
      metadata: {
        rawMetaEcho: { message: { app_id: 123456789, is_echo: true } },
      },
      content: 'Hi',
    });
  });

  it('retains attachment metadata without requiring a text body', () => {
    const [message] = normalizeMetaPayload({
      object: 'page',
      entry: [
        {
          id: 'page-1',
          messaging: [
            {
              sender: { id: 'customer-1' },
              timestamp: 1_760_000_000_000,
              message: {
                mid: 'mid-image',
                attachments: [
                  {
                    type: 'image',
                    payload: { url: 'https://example.test/image.jpg' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    expect(message).toMatchObject({ messageType: 'IMAGE', content: null });
    expect(message.metadata).toEqual({
      attachments: [
        { type: 'image', payload: { url: 'https://example.test/image.jpg' } },
      ],
    });
  });

  it('records a durable receipt before enqueueing only its ID', async () => {
    const order: string[] = [];
    const message = {
      pageMetaId: 'page-1',
      metaMessageId: 'mid-queued',
      senderPsid: 'customer-1',
      timestamp: new Date(1_760_000_000_000).toISOString(),
      direction: 'INBOUND' as const,
      senderType: 'CUSTOMER' as const,
      content: 'Hi',
      messageType: 'TEXT' as const,
    };
    const receipts = {
      record: jest.fn(() => {
        order.push('record');
        return Promise.resolve({ id: 'receipt-1', shouldQueue: true });
      }),
      recoverStale: jest.fn(() => Promise.resolve()),
      claimForQueue: jest.fn(() => {
        order.push('claim');
        return Promise.resolve(true);
      }),
      markPending: jest.fn(() => Promise.resolve()),
    };
    const queue = {
      add: jest.fn((...args: unknown[]) => {
        order.push('queue');
        return Promise.resolve(args);
      }),
    };
    const service = new MetaWebhookService(
      { get: () => '' } as unknown as ConfigService,
      queue as unknown as Queue,
      receipts as never,
    );

    await expect(
      service.enqueue({
        object: 'page',
        entry: [
          {
            id: message.pageMetaId,
            messaging: [
              {
                sender: { id: message.senderPsid },
                recipient: { id: message.pageMetaId },
                timestamp: 1_760_000_000_000,
                message: { mid: message.metaMessageId, text: 'Hi' },
              },
            ],
          },
        ],
      }),
    ).resolves.toEqual({ status: 'accepted', queued: 1 });
    expect(receipts.record).toHaveBeenCalledWith(message);
    const jobOptions = queue.add.mock.calls[0]?.[2] as
      { jobId?: unknown } | undefined;
    expect(typeof jobOptions?.jobId).toBe('string');
    expect(String(jobOptions?.jobId)).toMatch(/^receipt-1-/);
    expect(order).toEqual(['record', 'claim', 'queue']);
  });
});

function createService(values: Record<string, string>) {
  const config = {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
  const queue = {
    add: jest.fn().mockResolvedValue(undefined),
  } as unknown as Queue;
  const receipts = {
    record: jest.fn().mockResolvedValue({ id: 'receipt-1', shouldQueue: true }),
    listPending: jest.fn().mockResolvedValue([]),
    recoverStale: jest.fn().mockResolvedValue(undefined),
    claimForQueue: jest.fn().mockResolvedValue(true),
    getForProcessing: jest.fn().mockResolvedValue(null),
    markPending: jest.fn().mockResolvedValue(undefined),
    markProcessed: jest.fn().mockResolvedValue(undefined),
    markFailure: jest.fn().mockResolvedValue(undefined),
    listFailed: jest.fn().mockResolvedValue([]),
    queueFailed: jest.fn().mockResolvedValue(false),
  };
  return new MetaWebhookService(config, queue, receipts);
}

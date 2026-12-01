import axios from 'axios';
import { MetaMessengerClient } from './meta-messenger.client';

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

describe('MetaMessengerClient', () => {
  const post = jest.spyOn(axios, 'post');
  const credentials = {
    getCredentials: jest.fn().mockResolvedValue({
      metaPageId: 'synthetic-page-id',
      accessToken: 'synthetic-page-token',
      graphApiVersion: 'v26.0',
    }),
  };
  let client: MetaMessengerClient;

  beforeEach(() => {
    jest.clearAllMocks();
    post.mockResolvedValue({
      data: {
        recipient_id: 'synthetic-recipient',
        message_id: 'synthetic-mid',
      },
    });
    client = new MetaMessengerClient(credentials);
  });

  it('sends ordinary text with the standard response messaging type and no tag', async () => {
    await client.sendTextMessage({
      metaPageId: 'synthetic-page-id',
      recipientPsid: 'synthetic-recipient',
      text: 'A standard-window reply.',
    });

    expect(post).toHaveBeenCalledWith(
      expect.stringContaining('/synthetic-page-id/messages'),
      {
        recipient: { id: 'synthetic-recipient' },
        messaging_type: 'RESPONSE',
        message: { text: 'A standard-window reply.' },
      },
      expect.objectContaining({
        params: { access_token: 'synthetic-page-token' },
      }),
    );
  });

  it('sends Human Agent text as a tagged message', async () => {
    await client.sendTextMessage({
      metaPageId: 'synthetic-page-id',
      recipientPsid: 'synthetic-recipient',
      text: 'A manual support reply.',
      messageTag: 'HUMAN_AGENT',
    });

    expect(post).toHaveBeenCalledWith(
      expect.stringContaining('/synthetic-page-id/messages'),
      {
        recipient: { id: 'synthetic-recipient' },
        messaging_type: 'MESSAGE_TAG',
        tag: 'HUMAN_AGENT',
        message: { text: 'A manual support reply.' },
      },
      expect.objectContaining({
        params: { access_token: 'synthetic-page-token' },
      }),
    );
  });

  it('sends Human Agent media as a tagged message', async () => {
    await client.sendMediaAttachment({
      metaPageId: 'synthetic-page-id',
      recipientPsid: 'synthetic-recipient',
      type: 'image',
      attachmentId: 'synthetic-attachment-id',
      messageTag: 'HUMAN_AGENT',
    });

    expect(post).toHaveBeenCalledWith(
      expect.stringContaining('/synthetic-page-id/messages'),
      {
        recipient: { id: 'synthetic-recipient' },
        messaging_type: 'MESSAGE_TAG',
        tag: 'HUMAN_AGENT',
        message: {
          attachment: {
            type: 'image',
            payload: { attachment_id: 'synthetic-attachment-id' },
          },
        },
      },
      expect.objectContaining({
        params: { access_token: 'synthetic-page-token' },
      }),
    );
  });
});

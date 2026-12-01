import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import axios from 'axios';
import { ApplicationException } from '../../../../core/common/application.exception';
import { FACEBOOK_PAGE_CREDENTIAL_PROVIDER } from '../../../facebook-pages/application/facebook-page-credentials.port';
import type { FacebookPageCredentialProvider } from '../../../facebook-pages/application/facebook-page-credentials.port';
import type {
  MessengerClient,
  SendMediaAttachmentInput,
  SendTextMessageInput,
  SendTextMessageResult,
  UploadMediaAttachmentInput,
  UploadMediaAttachmentResult,
} from '../../application/messenger-client.port';

@Injectable()
export class MetaMessengerClient implements MessengerClient {
  constructor(
    @Inject(FACEBOOK_PAGE_CREDENTIAL_PROVIDER)
    private readonly credentials: FacebookPageCredentialProvider,
  ) {}

  async sendTextMessage(
    input: SendTextMessageInput,
  ): Promise<SendTextMessageResult> {
    const credentials = await this.credentials.getCredentials(input.metaPageId);
    try {
      const response = await axios.post<{
        recipient_id?: string;
        message_id?: string;
      }>(
        `https://graph.facebook.com/${credentials.graphApiVersion}/${credentials.metaPageId}/messages`,
        {
          recipient: { id: input.recipientPsid },
          messaging_type: input.messageTag ? 'MESSAGE_TAG' : 'RESPONSE',
          ...(input.messageTag ? { tag: input.messageTag } : {}),
          message: { text: input.text },
        },
        { params: { access_token: credentials.accessToken }, timeout: 10_000 },
      );
      if (!response.data.message_id)
        throw new Error('Meta did not return a message id.');
      return {
        recipientId: response.data.recipient_id ?? input.recipientPsid,
        messageId: response.data.message_id,
      };
    } catch {
      throw new ApplicationException(
        'FACEBOOK_SEND_FAILED',
        'Facebook Messenger could not send the reply.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  async uploadMediaAttachment(
    input: UploadMediaAttachmentInput,
  ): Promise<UploadMediaAttachmentResult> {
    const credentials = await this.credentials.getCredentials(input.metaPageId);
    const form = new FormData();
    form.append(
      'message',
      JSON.stringify({
        attachment: {
          type: input.type,
          payload: { is_reusable: true },
        },
      }),
    );
    form.append(
      'filedata',
      new Blob([Uint8Array.from(input.bytes)], { type: input.mimeType }),
      input.fileName,
    );

    try {
      const response = await axios.post<{ attachment_id?: string }>(
        `https://graph.facebook.com/${credentials.graphApiVersion}/${credentials.metaPageId}/message_attachments`,
        form,
        {
          params: { access_token: credentials.accessToken },
          timeout: 30_000,
        },
      );
      if (!response.data.attachment_id)
        throw new Error('Meta did not return an attachment id.');
      return { attachmentId: response.data.attachment_id };
    } catch {
      throw new ApplicationException(
        'FACEBOOK_ATTACHMENT_UPLOAD_FAILED',
        'Facebook Messenger could not upload the attachment.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  async sendMediaAttachment(
    input: SendMediaAttachmentInput,
  ): Promise<SendTextMessageResult> {
    const credentials = await this.credentials.getCredentials(input.metaPageId);
    try {
      const response = await axios.post<{
        recipient_id?: string;
        message_id?: string;
      }>(
        `https://graph.facebook.com/${credentials.graphApiVersion}/${credentials.metaPageId}/messages`,
        {
          recipient: { id: input.recipientPsid },
          messaging_type: input.messageTag ? 'MESSAGE_TAG' : 'RESPONSE',
          ...(input.messageTag ? { tag: input.messageTag } : {}),
          message: {
            attachment: {
              type: input.type,
              payload: { attachment_id: input.attachmentId },
            },
          },
        },
        { params: { access_token: credentials.accessToken }, timeout: 10_000 },
      );
      if (!response.data.message_id)
        throw new Error('Meta did not return a message id.');
      return {
        recipientId: response.data.recipient_id ?? input.recipientPsid,
        messageId: response.data.message_id,
      };
    } catch {
      throw new ApplicationException(
        'FACEBOOK_SEND_FAILED',
        'Facebook Messenger could not send the reply.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }
}

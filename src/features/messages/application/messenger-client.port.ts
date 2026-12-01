export const MESSENGER_CLIENT = Symbol('MESSENGER_CLIENT');

export type MessengerMessageTag = 'HUMAN_AGENT';

export interface SendTextMessageInput {
  metaPageId: string;
  recipientPsid: string;
  text: string;
  messageTag?: MessengerMessageTag;
}

export interface SendTextMessageResult {
  recipientId: string;
  messageId: string;
}

export type MessengerAttachmentType = 'image' | 'video' | 'audio' | 'file';

export interface UploadMediaAttachmentInput {
  metaPageId: string;
  type: MessengerAttachmentType;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
}

export interface UploadMediaAttachmentResult {
  attachmentId: string;
}

export interface SendMediaAttachmentInput {
  metaPageId: string;
  recipientPsid: string;
  type: MessengerAttachmentType;
  attachmentId: string;
  messageTag?: MessengerMessageTag;
}

export interface MessengerClient {
  sendTextMessage(input: SendTextMessageInput): Promise<SendTextMessageResult>;
  uploadMediaAttachment?(
    input: UploadMediaAttachmentInput,
  ): Promise<UploadMediaAttachmentResult>;
  sendMediaAttachment?(
    input: SendMediaAttachmentInput,
  ): Promise<SendTextMessageResult>;
}

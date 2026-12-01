import { createHash } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { MessageType } from '@prisma/client';
import { ApplicationException } from '../../../core/common/application.exception';
import type { MessengerAttachmentType } from './messenger-client.port';

export const MAX_MEDIA_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export interface UploadedMediaFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface ValidatedMediaAttachment {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  type: MessengerAttachmentType;
  messageType: MessageType;
  bytes: Buffer;
}

type MediaTypeRule = {
  mimeType: string;
  extension: string;
  attachmentType: MessengerAttachmentType;
  messageType: MessageType;
  signature: (bytes: Buffer) => boolean;
};

const rules: MediaTypeRule[] = [
  {
    mimeType: 'image/jpeg',
    extension: '.jpg',
    attachmentType: 'image',
    messageType: MessageType.IMAGE,
    signature: (bytes) =>
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff,
  },
  {
    mimeType: 'image/png',
    extension: '.png',
    attachmentType: 'image',
    messageType: MessageType.IMAGE,
    signature: (bytes) =>
      bytes.length >= 8 &&
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  {
    mimeType: 'image/gif',
    extension: '.gif',
    attachmentType: 'image',
    messageType: MessageType.IMAGE,
    signature: (bytes) =>
      bytes.length >= 6 &&
      (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
        bytes.subarray(0, 6).toString('ascii') === 'GIF89a'),
  },
  {
    mimeType: 'video/mp4',
    extension: '.mp4',
    attachmentType: 'video',
    messageType: MessageType.VIDEO,
    signature: (bytes) =>
      bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp',
  },
  {
    mimeType: 'audio/mpeg',
    extension: '.mp3',
    attachmentType: 'audio',
    messageType: MessageType.AUDIO,
    signature: (bytes) =>
      bytes.length >= 3 &&
      (bytes.subarray(0, 3).toString('ascii') === 'ID3' ||
        (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)),
  },
];

const blockedExtensions = new Set([
  '.bat',
  '.cmd',
  '.com',
  '.dll',
  '.docm',
  '.exe',
  '.hta',
  '.js',
  '.jse',
  '.msi',
  '.ps1',
  '.scr',
  '.vbs',
  '.xlsm',
  '.xlam',
  '.pptm',
  '.ppam',
  '.zip',
  '.7z',
]);

export function validateMediaAttachment(
  file: UploadedMediaFile,
): ValidatedMediaAttachment {
  if (
    !file ||
    !Buffer.isBuffer(file.buffer) ||
    file.size !== file.buffer.length
  ) {
    throw invalidMedia('The uploaded attachment is invalid.');
  }
  if (file.size < 1) throw invalidMedia('Choose a non-empty attachment.');
  if (file.size > MAX_MEDIA_ATTACHMENT_BYTES) {
    throw new ApplicationException(
      'MESSAGE_ATTACHMENT_TOO_LARGE',
      'Attachments must be 25 MB or smaller.',
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }

  const rawName = String(file.originalname ?? '').normalize('NFKC');
  const leafName = rawName.split(/[\\/]/).at(-1) ?? '';
  const extensions = Array.from(leafName.matchAll(/\.[^.]+/g), ([match]) =>
    match.toLowerCase(),
  );
  const extension = extensions.at(-1) ?? '';
  if (extensions.some((candidate) => blockedExtensions.has(candidate))) {
    throw invalidMedia('This file type cannot be sent.');
  }

  const rule = rules.find((candidate) => candidate.mimeType === file.mimetype);
  const extensionMatches = rule
    ? rule.extension === '.jpg'
      ? extension === '.jpg' || extension === '.jpeg'
      : extension === rule.extension
    : false;
  if (!rule || !extensionMatches || !rule.signature(file.buffer)) {
    throw invalidMedia(
      'The file name, type, and contents must match a supported attachment.',
    );
  }

  const fileName = sanitizeFileName(
    rawName,
    extension === '.jpeg' ? '.jpeg' : rule.extension,
  );
  return {
    fileName,
    mimeType: rule.mimeType,
    sizeBytes: file.size,
    sha256: createSha256(file.buffer),
    type: rule.attachmentType,
    messageType: rule.messageType,
    bytes: Buffer.from(file.buffer),
  };
}

function sanitizeFileName(input: string, extension: string): string {
  const leaf = input.split(/[\\/]/).at(-1) ?? '';
  const originalStem = leaf.slice(
    0,
    Math.max(0, leaf.length - extension.length),
  );
  const stem = originalStem
    .replace(/\p{Cc}/gu, '')
    .replace(/[^\p{L}\p{N}._ -]/gu, '_')
    .replace(/^\.+/, '')
    .trim()
    .replace(/[ .]+$/g, '')
    .slice(0, 180);
  return `${stem || 'attachment'}${extension}`;
}

function createSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function invalidMedia(message: string): ApplicationException {
  return new ApplicationException(
    'MESSAGE_ATTACHMENT_INVALID',
    message,
    HttpStatus.BAD_REQUEST,
  );
}

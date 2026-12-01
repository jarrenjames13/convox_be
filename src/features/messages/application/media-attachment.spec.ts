import { createHash } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { MessageType } from '@prisma/client';
import { ApplicationException } from '../../../core/common/application.exception';
import {
  validateMediaAttachment,
  MAX_MEDIA_ATTACHMENT_BYTES,
} from './media-attachment';

function upload(
  name: string,
  mimetype: string,
  buffer: Buffer,
  size = buffer.length,
) {
  return { originalname: name, mimetype, buffer, size };
}

function expectApplicationError(
  operation: () => unknown,
  code: string,
  status?: number,
) {
  let thrown: unknown;
  try {
    operation();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ApplicationException);
  expect((thrown as ApplicationException).code).toBe(code);
  if (status !== undefined) {
    expect((thrown as ApplicationException).getStatus()).toBe(status);
  }
}

const fixtures = [
  {
    name: 'photo.jpg',
    mimetype: 'image/jpeg',
    bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    type: 'image',
    messageType: MessageType.IMAGE,
  },
  {
    name: 'photo.png',
    mimetype: 'image/png',
    bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]),
    type: 'image',
    messageType: MessageType.IMAGE,
  },
  {
    name: 'animation.gif',
    mimetype: 'image/gif',
    bytes: Buffer.from('GIF89a', 'ascii'),
    type: 'image',
    messageType: MessageType.IMAGE,
  },
  {
    name: 'clip.mp4',
    mimetype: 'video/mp4',
    bytes: Buffer.from('0000ftypisom0000', 'ascii'),
    type: 'video',
    messageType: MessageType.VIDEO,
  },
  {
    name: 'voice.mp3',
    mimetype: 'audio/mpeg',
    bytes: Buffer.from('ID3\u0004\u0000\u0000', 'ascii'),
    type: 'audio',
    messageType: MessageType.AUDIO,
  },
] as const;

describe('validateMediaAttachment', () => {
  it.each(fixtures)(
    'accepts $mimetype when its extension and signature match',
    ({ name, mimetype, bytes, type, messageType }) => {
      const result = validateMediaAttachment(upload(name, mimetype, bytes));

      expect(result).toMatchObject({
        fileName: name,
        mimeType: mimetype,
        sizeBytes: bytes.length,
        type,
        messageType,
      });
      expect(result.sha256).toBe(
        createHash('sha256').update(bytes).digest('hex'),
      );
      expect(result.bytes).toEqual(bytes);
      expect(result.bytes).not.toBe(bytes);
    },
  );

  it('accepts the common JPEG extension alias', () => {
    const result = validateMediaAttachment(
      upload('photo.jpeg', 'image/jpeg', fixtures[0].bytes),
    );
    expect(result.fileName).toBe('photo.jpeg');
  });

  it('rejects a mismatched extension, MIME type, or file signature', () => {
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload('photo.png', 'image/jpeg', fixtures[0].bytes),
        ),
      'MESSAGE_ATTACHMENT_INVALID',
    );
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload('photo.jpg', 'image/jpeg', Buffer.from('not a jpeg')),
        ),
      'MESSAGE_ATTACHMENT_INVALID',
    );
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload('photo.jpg', 'application/x-msdownload', fixtures[0].bytes),
        ),
      'MESSAGE_ATTACHMENT_INVALID',
    );
  });

  it('rejects missing, size-inconsistent, empty, and oversized uploads', () => {
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload('photo.jpg', 'image/jpeg', fixtures[0].bytes, 2),
        ),
      'MESSAGE_ATTACHMENT_INVALID',
    );
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload('photo.jpg', 'image/jpeg', Buffer.alloc(0)),
        ),
      'MESSAGE_ATTACHMENT_INVALID',
    );
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload(
            'photo.jpg',
            'image/jpeg',
            Buffer.alloc(MAX_MEDIA_ATTACHMENT_BYTES + 1),
          ),
        ),
      'MESSAGE_ATTACHMENT_TOO_LARGE',
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  });

  it.each([
    'payload.exe',
    'script.js',
    'document.docm',
    'archive.zip',
    'payload.exe.jpg',
  ])('rejects dangerous or archive extension %s', (name) => {
    expectApplicationError(
      () =>
        validateMediaAttachment(upload(name, 'image/jpeg', fixtures[0].bytes)),
      'MESSAGE_ATTACHMENT_INVALID',
    );
  });

  it('rejects PDF files because only image, audio, and video formats are enabled', () => {
    expectApplicationError(
      () =>
        validateMediaAttachment(
          upload(
            'document.pdf',
            'application/pdf',
            Buffer.from('%PDF-1.7\nplain document', 'ascii'),
          ),
        ),
      'MESSAGE_ATTACHMENT_INVALID',
    );
  });

  it('strips path components and replaces unsafe filename characters', () => {
    const result = validateMediaAttachment(
      upload('../../folder/a strange?.png', 'image/png', fixtures[1].bytes),
    );

    expect(result.fileName).toBe('a strange_.png');
  });
});

import { randomInt } from 'node:crypto';

const PASSWORD_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Generate an alphanumeric password with unbiased cryptographic sampling. */
export function generateTemporaryPassword(length = 16): string {
  if (!Number.isSafeInteger(length) || length < 1 || length > 128)
    throw new RangeError('Temporary password length is invalid.');
  let password = '';
  for (let index = 0; index < length; index += 1)
    password += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return password;
}

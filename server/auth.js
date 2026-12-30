import { randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes: i l o 0 1

export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

export async function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export const tempPassword = () => Array.from({ length: 9 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (t) => createHash('sha256').update(t).digest('hex');

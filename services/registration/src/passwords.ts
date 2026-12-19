import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

// scrypt with a modest cost: demo data creates tens of thousands of logins.
const N = 1 << 12;

export function hashPassword(password: string, salt = randomBytes(16).toString('hex')): string {
  const key = scryptSync(password, salt, 32, { N }).toString('hex');
  return `scrypt$${salt}$${key}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const candidate = scryptSync(password, salt, 32, { N });
  return timingSafeEqual(candidate, Buffer.from(key, 'hex'));
}

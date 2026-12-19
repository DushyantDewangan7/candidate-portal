import jwt from 'jsonwebtoken';
import type { RequestHandler } from 'express';
import type { Role } from '@ph/contracts';
import { env } from './config';
import { HttpError } from './http-error';

export interface AuthUser {
  sub: string;
  role: Role;
  candidateId?: string;
  departmentId?: string;
  hubId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const secret = () => env('JWT_SECRET', 'dev-only-jwt-secret-change-me');

export function signToken(user: AuthUser, expiresIn: jwt.SignOptions['expiresIn'] = '12h'): string {
  return jwt.sign(user, secret(), { expiresIn });
}

export function verifyToken(token: string): AuthUser {
  const decoded = jwt.verify(token, secret()) as AuthUser & { iat: number; exp: number };
  const { iat: _i, exp: _e, ...user } = decoded;
  return user;
}

/** Rejects requests without a valid token, or whose role is not in `roles` (when given). */
export function requireAuth(...roles: Role[]): RequestHandler {
  return (req, _res, next) => {
    const header = req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) return next(new HttpError(401, 'unauthenticated', 'Sign in first'));
    try {
      req.user = verifyToken(token);
    } catch {
      return next(new HttpError(401, 'unauthenticated', 'Session expired or invalid'));
    }
    if (roles.length && !roles.includes(req.user.role)) return next(new HttpError(403, 'forbidden', 'Not allowed for your role'));
    next();
  };
}

/** Candidates may only touch their own records; staff roles listed in `staff` may touch any. */
export function assertSelfOr(user: AuthUser | undefined, candidateId: string, staff: Role[] = []): void {
  if (!user) throw new HttpError(401, 'unauthenticated', 'Sign in first');
  if (user.role === 'candidate' && user.candidateId === candidateId) return;
  if (staff.includes(user.role)) return;
  throw new HttpError(403, 'forbidden', 'You can only see your own records');
}

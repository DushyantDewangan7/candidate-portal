import { databaseOf, type ServiceName } from '@ph/contracts';

export function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing environment variable ${name}`);
}

export const intEnv = (name: string, fallback: number) => Number(env(name, String(fallback)));

/**
 * Each service logs in as its own Postgres role to its own database. Defaults target the
 * compose stack from the host (tests, local runs); inside compose PGHOST=postgres.
 */
export function databaseUrlFor(service: ServiceName): string {
  const explicit = process.env.DATABASE_URL;
  if (explicit) return explicit;
  const db = databaseOf[service];
  const host = env('PGHOST', 'localhost');
  const port = env('PGPORT', '5432');
  return `postgres://${db}:${db}_pw@${host}:${port}/${db}`;
}

export const redisUrl = () => env('REDIS_URL', 'redis://localhost:6379');

export function serviceUrl(service: ServiceName | 'ops'): string {
  const key = `URL_${service.toUpperCase().replace(/-/g, '_')}`;
  const ports: Record<string, number> = {
    registration: 4001, payments: 4002, 'exam-ops': 4003, 'admit-cards': 4004, scanning: 4005,
    scoring: 4006, notifications: 4007, 'public-query': 4008, ops: 4009,
  };
  return env(key, `http://localhost:${ports[service]}`);
}

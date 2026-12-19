import { sql } from 'drizzle-orm';
import type { EventEnvelope, EventType, ServiceName } from '@ph/contracts';
import { applyEvent, getRedis, HttpError, serviceUrl, type Db, type HandlerSpec } from '@ph/platform';
import { handlers } from './handlers';
import { invalidateRevisionCache } from './core';

/** Where each piece of this read model comes from. */
const SOURCES: { service: ServiceName; types: EventType[] }[] = [
  { service: 'admit-cards', types: ['AdmitCardIssued', 'AdmitCardRevoked', 'AdmitCardRunProgress'] },
  { service: 'scoring', types: ['ResultRevisionStaged', 'ResultRevisionDisarmed'] },
];
const PAGE = 1000;

interface FeedPage {
  events: EventEnvelope[];
  nextAfter: number;
}

async function fetchPage(service: ServiceName, types: EventType[], after: number, limit = PAGE): Promise<FeedPage> {
  const url = `${serviceUrl(service)}/internal/feed?after=${after}&limit=${limit}&types=${types.join(',')}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${service} feed answered ${res.status}`);
  return (await res.json()) as FeedPage;
}

async function clearResultCache() {
  try {
    const redis = getRedis();
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'res:*', 'COUNT', 1000);
      if (keys.length) await redis.unlink(...keys);
      cursor = next;
    } while (cursor !== '0');
  } catch {
    /* cached rows are per revision number and immutable; a stale entry is still correct */
  }
}

let running = false;

/**
 * S18 read side: empty this service's tables and replay the producers' history feeds through the
 * same handlers the live consumer uses. Checks that every producer answers before truncating,
 * so a producer outage cannot leave the read model empty.
 */
export async function rebuild(db: Db) {
  if (running) throw new HttpError(409, 'rebuild_running', 'A rebuild is already running');
  running = true;
  try {
    for (const s of SOURCES) {
      try {
        await fetchPage(s.service, s.types, 0, 1);
      } catch (err) {
        throw new HttpError(503, 'producer_unavailable', `Cannot read the ${s.service} feed; nothing was changed`, { error: (err as Error).message });
      }
    }
    await db.execute(sql`truncate inbox, cards, runs, results, revisions`);
    invalidateRevisionCache();
    await clearResultCache();

    const events: Record<string, number> = {};
    let applied = 0;
    let duplicates = 0;
    const errors: { eventId: string; type: string; error: string }[] = [];
    for (const s of SOURCES) {
      events[s.service] = 0;
      let after = 0;
      for (;;) {
        const page = await fetchPage(s.service, s.types, after);
        if (!page.events.length) break;
        for (const e of page.events) {
          events[s.service]++;
          const spec = (handlers as Partial<Record<EventType, HandlerSpec>>)[e.type];
          if (!spec) continue;
          try {
            if ((await applyEvent(db, spec, e)) === 'applied') applied++;
            else duplicates++;
          } catch (err) {
            errors.push({ eventId: e.id, type: e.type, error: (err as Error).message });
          }
        }
        if (page.nextAfter <= after) break;
        after = page.nextAfter;
      }
    }
    invalidateRevisionCache();
    const count = async (table: string) => Number(((await db.execute(sql.raw(`select count(*) as n from ${table}`))) as any).rows[0].n);
    return {
      events,
      applied,
      duplicates,
      failed: errors.length,
      errors: errors.slice(0, 20),
      tables: { cards: await count('cards'), runs: await count('runs'), revisions: await count('revisions'), results: await count('results') },
    };
  } finally {
    running = false;
  }
}

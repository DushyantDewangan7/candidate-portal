// Demo data for a fresh stack (fictional people only). Runs once from `docker compose up` and is
// safe to re-run: every step checks what already exists. Everything goes through the services'
// public or ops-only APIs and their events, never into a database directly.
import { loginAs } from '../../runner/src/client';
import { centres, vacancies } from './world';

const SEED = Number(process.env.SEED ?? 42);
const COUNT = Number(process.env.SEED_CANDIDATES ?? 10_000);

async function retry<T>(label: string, fn: () => Promise<T>, attempts = 30): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      console.log(`  waiting for ${label} (${(err as Error).message.slice(0, 120)})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function main() {
  console.log(`Seeding ParikshaHub demo data: ${COUNT} candidates, seed ${SEED}`);
  const ops = await retry('registration', () => loginAs('ops'));
  const controller = await loginAs('controller');

  // 1. Centres and physical seats (exam-ops).
  const existing = await retry('exam-ops', () => controller.get<any>('exam-ops', '/centres'));
  const centreList = Array.isArray(existing) ? existing : (existing.centres ?? []);
  if (centreList.length === 0) {
    const specs = centres(COUNT, SEED);
    await controller.post('exam-ops', '/centres', { centres: specs });
    console.log(`  centres: ${specs.length} created (${specs.reduce((s, c) => s + c.seatsPerShift * 3, 0)} seats over 3 shifts)`);
  } else console.log(`  centres: ${centreList.length} already present`);

  // 2. Vacancies per department (scoring).
  await retry('scoring', () => controller.put('scoring', '/vacancies', vacancies(COUNT)));
  console.log('  vacancies set');

  // 3. Candidates and applications (registration); waived ones confirm at once.
  const stats = await ops.get<Record<string, number>>('registration', '/internal/stats');
  const have = (stats.SUBMITTED ?? 0) + (stats.CONFIRMED ?? 0);
  if (have >= COUNT) {
    console.log(`  candidates: ${have} already present`);
  } else {
    const created = await ops.post<{ created: number; waived: number; toPay: string[] }>('registration', '/internal/seed/candidates', { count: COUNT, seed: SEED, start: 1 });
    console.log(`  candidates: ${created.created} created, ${created.waived} fee-waived`);
    // 4. Exam fees through the payments service: FeePaid events confirm the applications.
    for (let i = 0; i < created.toPay.length; i += 1000) {
      await ops.post('payments', '/internal/seed-paid', { candidateIds: created.toPay.slice(i, i + 1000) });
    }
    console.log(`  fees: ${created.toPay.length} paid through payments`);
  }

  // 5. Wait until registration has confirmed everyone (events flowing end to end).
  const confirmed = await retry(
    'confirmations',
    async () => {
      const s = await ops.get<Record<string, number>>('registration', '/internal/stats');
      if ((s.CONFIRMED ?? 0) < COUNT) throw new Error(`${s.CONFIRMED ?? 0}/${COUNT} confirmed`);
      return s.CONFIRMED;
    },
    300,
  );
  console.log(`  confirmed: ${confirmed}`);
  console.log(`
Seed done. Open http://localhost:8080
  candidate: cand000001 / demo123
  staff:     controller, finance, expert, helpdesk, ops, invigilator, hub-01, dept-01 (all demo123)
Next: docker compose run --rm runner all --seed ${SEED}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Seed failed:', err.message);
    process.exit(1);
  });

import { closeRedis } from '@ph/platform';
import { checkInvariants, createCtx, ScenarioFailure } from './context';
import { scenarios } from './scenarios';

const HELP = `ParikshaHub scenario runner

  scenario <n|all> [--seed <int>]   run one scenario end to end (or all, in lifecycle order),
                                    injecting its faults, then check every invariant
  invariants                        print the invariant report of every service
  list                              list scenarios

Examples:
  docker compose run --rm runner scenario 4 --seed 42
  docker compose run --rm runner all --seed 7
`;

async function main() {
  const args = process.argv.slice(2);
  const seedIdx = args.indexOf('--seed');
  const seed = seedIdx >= 0 ? Number(args[seedIdx + 1]) : 42;
  // Drop flags and the value after --seed (only when --seed was given: otherwise index 0 is the command).
  const [cmd, which] = args.filter((a, i) => !a.startsWith('--') && (seedIdx < 0 || i !== seedIdx + 1));

  if (!cmd || cmd === '--help' || cmd === 'help') {
    console.log(HELP);
    return 0;
  }
  if (cmd === 'list') {
    for (const s of scenarios) console.log(`${String(s.id).padStart(2)}  ${s.title}`);
    return 0;
  }
  const ctx = await createCtx(seed);
  if (cmd === 'invariants') {
    return (await printInvariants(ctx)) ? 0 : 1;
  }
  const selected = cmd === 'all' || which === 'all' ? scenarios : scenarios.filter((s) => String(s.id) === (cmd === 'scenario' ? which : cmd));
  if (!selected.length) {
    console.error(`Unknown scenario "${which ?? cmd}". Try: list`);
    return 2;
  }
  const results: Array<{ id: number; title: string; ok: boolean; ms: number; error?: string }> = [];
  for (const s of selected) {
    console.log(`\n▶ Scenario ${s.id}: ${s.title}  (seed ${seed})`);
    const started = Date.now();
    try {
      await s.run(ctx);
      const inv = await printInvariants(ctx);
      if (!inv) throw new ScenarioFailure('an invariant does not hold after the scenario');
      results.push({ id: s.id, title: s.title, ok: true, ms: Date.now() - started });
      console.log(`  PASS (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    } catch (err) {
      const msg = (err as Error).message;
      results.push({ id: s.id, title: s.title, ok: false, ms: Date.now() - started, error: msg });
      console.log(`  FAIL: ${msg}`);
      if (!(err instanceof ScenarioFailure)) console.log((err as Error).stack);
    } finally {
      await s.cleanup?.(ctx).catch(() => {});
    }
  }
  console.log('\nSummary');
  for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  S${String(r.id).padEnd(3)} ${r.title}${r.error ? ` — ${r.error}` : ''}`);
  return results.every((r) => r.ok) ? 0 : 1;
}

async function printInvariants(ctx: Awaited<ReturnType<typeof createCtx>>): Promise<boolean> {
  const report = await checkInvariants(ctx);
  console.log('  Invariants:');
  for (const s of report.services) {
    for (const r of s.results) console.log(`    ${r.ok ? 'ok  ' : 'FAIL'} ${r.id}${r.ok ? '' : ` — ${r.detail ?? ''}`}`);
  }
  return report.ok;
}

main()
  .then(async (code) => {
    await closeRedis();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(err);
    await closeRedis();
    process.exit(1);
  });

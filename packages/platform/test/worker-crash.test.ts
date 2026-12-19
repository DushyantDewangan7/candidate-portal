import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers';
import { queue, startWorker, closeQueues } from '../src/jobs';
import { closeRedis, getRedis } from '../src/redis';

const fixture = fileURLToPath(new URL('./fixtures/crashy-worker.ts', import.meta.url));

afterAll(async () => {
  await closeQueues();
  await closeRedis();
});

describe('worker crash', () => {
  it('job of a killed worker is retried by another', async () => {
    const name = `test-crash-${Date.now()}`;
    await getRedis().del('ph:faults:crashy');
    const job = await queue(name).add('work', { traceId: 'tr_crashtest01' });

    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', fixture, name], { env: process.env, stdio: 'ignore' });
      child.on('exit', (code) => resolve(code));
    });
    expect(exitCode).toBe(137);

    const done = new Promise<string>((resolve) => {
      const w = startWorker(name, async () => 'finished by the second worker', { lockDuration: 3000 });
      w.on('completed', async (j, result) => {
        if (j.id === job.id) {
          await w.close();
          resolve(result as string);
        }
      });
    });
    expect(await done).toBe('finished by the second worker');
    const final = await queue(name).getJob(job.id!);
    expect(final?.finishedOn).toBeTruthy();
  });
});

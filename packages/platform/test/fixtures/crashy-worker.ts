// Started as a child process by worker-crash.test.ts: picks up a job and dies halfway through it.
import { faults } from '../../src/faults';
import { startWorker } from '../../src/jobs';

const name = process.argv[2];
await faults.set('crashy', { crashAfter: 1 });
startWorker(
  name,
  async () => {
    await faults.tick('crashy'); // exits the process with code 137
    return 'never';
  },
  { component: 'crashy', lockDuration: 3000 },
);

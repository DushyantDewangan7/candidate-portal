import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// On Windows a lower-case drive letter in the working directory ("d:\" vs "D:\") makes Vitest
// load itself twice and fail with "failed to find the runner". Normalise it before workers fork.
const root = fileURLToPath(new URL('.', import.meta.url)).replace(/^[a-z]:/, (d) => d.toUpperCase());
if (process.platform === 'win32' && process.cwd() !== root.replace(/[\\/]$/, '')) process.chdir(root);

export default defineConfig({
  root,
  test: {
    include: ['packages/*/test/**/*.test.ts', 'services/*/test/**/*.test.ts', 'tools/*/test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Integration tests share Postgres databases and Redis queues: run files one at a time.
    fileParallelism: false,
    pool: 'forks',
  },
});

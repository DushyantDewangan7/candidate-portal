import type { Logger } from './logger';

const hooks: Array<() => Promise<void> | void> = [];
let installed = false;

/** Registers cleanup to run on SIGTERM/SIGINT (docker stop), newest first. */
export function onShutdown(fn: () => Promise<void> | void, logger?: Logger): void {
  hooks.unshift(fn);
  if (installed) return;
  installed = true;
  const run = async (signal: string) => {
    logger?.info({ signal }, 'shutting down');
    for (const h of hooks) {
      try {
        await h();
      } catch {
        /* keep closing the rest */
      }
    }
    process.exit(0);
  };
  process.once('SIGTERM', () => void run('SIGTERM'));
  process.once('SIGINT', () => void run('SIGINT'));
}

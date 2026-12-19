// Stops, starts and kills compose services through the Docker Engine API when the runner
// container has the Docker socket mounted (docker-compose.yml does this for `runner`). Without
// it, scenarios that need to stop a component say so and skip only that step.
import http from 'node:http';
import { existsSync } from 'node:fs';

const SOCK = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const PROJECT = process.env.COMPOSE_PROJECT ?? 'parikshahub';

export const dockerAvailable = () => existsSync(SOCK);

function call(method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCK, method, path, headers: { 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        let body: any = data;
        try {
          body = data ? JSON.parse(data) : null;
        } catch {
          /* plain text */
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function containersOf(service: string): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.service=${service}`, `com.docker.compose.project=${PROJECT}`] }));
  const res = await call('GET', `/containers/json?all=1&filters=${filters}`);
  return (res.body as any[]).map((c) => c.Id);
}

export async function stopService(service: string): Promise<number> {
  const ids = await containersOf(service);
  for (const id of ids) await call('POST', `/containers/${id}/stop?t=2`);
  return ids.length;
}

export async function startService(service: string): Promise<number> {
  const ids = await containersOf(service);
  for (const id of ids) await call('POST', `/containers/${id}/start`);
  return ids.length;
}

export async function killService(service: string): Promise<number> {
  const ids = await containersOf(service);
  for (const id of ids) await call('POST', `/containers/${id}/kill`);
  return ids.length;
}

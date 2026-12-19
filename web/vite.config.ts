import { fileURLToPath } from 'node:url';
import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

/** Dev proxy: `/api/<service>/…` goes to that service on localhost, with the prefix removed (nginx does the same in production). */
const servicePorts: Record<string, number> = {
  registration: 4001,
  payments: 4002,
  'exam-ops': 4003,
  'admit-cards': 4004,
  scanning: 4005,
  scoring: 4006,
  notifications: 4007,
  ops: 4009,
};

const proxy: Record<string, ProxyOptions> = {};
for (const [name, port] of Object.entries(servicePorts)) {
  const prefix = `/api/${name}`;
  proxy[`${prefix}/`] = {
    target: `http://localhost:${port}`,
    changeOrigin: true,
    rewrite: (path) => path.slice(prefix.length) || '/',
  };
}

// public-query has no host port (it scales behind nginx), so the dev server reaches it through the gateway.
proxy['/api/public-query/'] = { target: 'http://localhost:8080', changeOrigin: true };

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: { port: 5173, proxy },
  preview: { port: 5173, proxy },
});

import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/scoring/src/schema.ts',
  out: './services/scoring/drizzle',
});

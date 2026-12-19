import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/exam-ops/src/schema.ts',
  out: './services/exam-ops/drizzle',
});

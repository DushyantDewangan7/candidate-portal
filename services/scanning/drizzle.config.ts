import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/scanning/src/schema.ts',
  out: './services/scanning/drizzle',
});

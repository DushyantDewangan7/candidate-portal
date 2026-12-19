import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/public-query/src/schema.ts',
  out: './services/public-query/drizzle',
});

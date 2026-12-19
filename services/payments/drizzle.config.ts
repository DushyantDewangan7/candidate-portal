import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/payments/src/schema.ts',
  out: './services/payments/drizzle',
});

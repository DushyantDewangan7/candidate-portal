import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/admit-cards/src/schema.ts',
  out: './services/admit-cards/drizzle',
});

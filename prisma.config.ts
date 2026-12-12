import "dotenv/config";
import { defineConfig } from 'prisma/config'
export default defineConfig({
  schema: 'prisma/schema.prisma',

  datasource: {
    // Prisma CLI (migrate, db push, studio) needs a direct, non-pooled connection:
    // Neon "-pooler" / Supavisor transaction mode breaks migrations.
    // The app runtime keeps using the pooled DATABASE_URL (src/lib/db.ts).
    url: process.env.DIRECT_URL || process.env.DATABASE_URL,
  },
  migrations: {
    path: "prisma/migrations",
    seed: 'tsx prisma/seed.ts',
  },
})

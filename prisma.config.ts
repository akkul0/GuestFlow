import 'dotenv/config'
import { defineConfig } from 'prisma/config'

// Prisma 7: bağlantı adresi şemada değil burada durur.
// Migration'lar MIGRATE_DATABASE_URL ile (şema değiştirme yetkili hesap),
// uygulama DATABASE_URL ile çalışır.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: process.env.MIGRATE_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://derleme@localhost/yok' },
})

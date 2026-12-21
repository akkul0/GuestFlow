import { defineConfig } from 'vitest/config'

// Testler gerçek Postgres ve Redis ister (veri silinir, ayrı veritabanı verin):
//   TEST_DATABASE_URL=postgresql://…/stayline_test TEST_REDIS_URL=redis://… npm test
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 40_000,
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://stayline@127.0.0.1:5544/stayline_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6399',
      JWT_SECRET: 'test-test-test-test-test-test-test',
      ENCRYPTION_KEY: 'test-anahtari-test-anahtari-test-anahtari',
      RATE_LIMIT_MAX: '100000',
      AI_PROVIDER: 'local',
      AI_DEBOUNCE_MS: '20',
      VOICE_API_SECRET: 'ses-sirri',
      WA_VERIFY_TOKEN: 'dogrula',
      META_APP_SECRET: 'uygulama-sirri',
      PMS_ALLOW_PRIVATE: '1',
      TZ: 'Europe/Istanbul',
    },
  },
})

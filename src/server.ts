import 'dotenv/config'
import { buildApp } from './app'
import { startCronJobs } from './config/cron'
import { backfillLegacyEnv } from './config/legacy-env-backfill'
import { encryptLegacySecrets } from './config/encrypt-legacy-secrets'
import { assertEncryptionConfig } from './common/utils/secrets'
import { flagKnownPasswords } from './config/known-passwords'
import { logger } from './config/logger'

const start = async () => {
  try {
    console.log('StayLine API başlıyor...')
    console.log('NODE_ENV:', process.env.NODE_ENV)
    console.log('PORT:', process.env.PORT)
    console.log('DATABASE_URL exists:', !!process.env.DATABASE_URL)
    console.log('REDIS_URL exists:', !!process.env.REDIS_URL)
    console.log('JWT_SECRET exists:', !!process.env.JWT_SECRET)

    // ENCRYPTION_KEY tanımlı ama hatalıysa (32 karakterden kısa) sunucu HİÇ açılmaz:
    // yanlış anahtarla açılıp token'ları çözemeyen bir sunucudan iyidir.
    const encryption = assertEncryptionConfig()
    console.log('ENCRYPTION_KEY exists:', encryption.enabled)

    const app = await buildApp()

    // Eski global ayarları (ELEVENLABS_AGENT_ID, ORDER_TAKER_PHONE) tek otel
    // varsa o otele bir kez aktarır. Cron'dan ÖNCE: toplayıcı ilk turda ajanı bulsun.
    await backfillLegacyEnv(app)

    // Şifreleme devreye girmeden önce kaydedilmiş token'ları şifrele (bir kez).
    await encryptLegacySecrets(app)

    // Arka planda: hesap sayısı arttıkça açılışı geciktirmesin
    void flagKnownPasswords(app).catch((err) => logger.error({ err }, 'Örnek şifre denetimi başarısız'))

    const port = parseInt(process.env.PORT ?? '3000')
    const host = process.env.HOST ?? '0.0.0.0'

    await app.listen({ port, host })

    // Zamanlanmış işleri başlat (yorum çekimleri, gece raporu, temizlik).
    // NOT: startCronJobs daha önce yazılmış ama hiç ÇAĞRILMAMIŞTI — bu satır
    // olmadan 23:55 rapor işi dahil hiçbir zamanlanmış iş çalışmıyordu.
    const jobs = startCronJobs(app)

    // Düzgün kapanış: yeni istek alınmaz, işlenmekte olan misafir mesajı biter,
    // bağlantılar kapanır. Eskiden her güncellemede cevap yarıda kesilebiliyordu.
    let closing = false
    const shutdown = async (signal: string) => {
      if (closing) return
      closing = true
      logger.info({ signal }, 'Sunucu kapanıyor')
      setTimeout(() => process.exit(1), 25_000).unref()
      for (const job of Object.values(jobs)) job.stop()
      await app.close().catch((err) => logger.error({ err }, 'Kapanış hatası'))
      process.exit(0)
    }
    process.on('SIGTERM', () => void shutdown('SIGTERM'))
    process.on('SIGINT', () => void shutdown('SIGINT'))

    logger.info(`StayLine API çalışıyor: http://${host}:${port}`)
  } catch (err) {
    console.error('Failed to start server:', err)
    logger.error(err)
    process.exit(1)
  }
}

// Tek bir isteğin yakalanmamış hatası bütün otellerin sunucusunu düşürmesin
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Yakalanmamış hata')
})

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err)
  process.exit(1)
})

start()

import fp from 'fastify-plugin'
import { FastifyInstance } from 'fastify'
import Redis from 'ioredis'

declare module 'fastify' {
  interface FastifyInstance {
    redis: Redis
  }
}

export const redisPlugin = fp(async (app: FastifyInstance) => {
  const redisUrl = process.env.REDIS_URL ?? process.env.REDIS_PRIVATE_URL ?? 'redis://localhost:6379'

  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
    enableOfflineQueue: false,
    connectTimeout: 10000,
    // Vazgeçmeden dener. Eskiden 3 denemeden sonra bırakıyordu: Redis kısa süre
    // yeniden başlasa API yeniden başlatılana kadar önbelleksiz kalıyordu.
    retryStrategy: (times) => Math.min(times * 200, 5000),
  })

  let lastErrorAt = 0
  redis.on('error', (err) => {
    if (Date.now() - lastErrorAt < 60_000) return
    lastErrorAt = Date.now()
    app.log.error({ err: err.message }, 'Redis bağlantı hatası')
  })

  try {
    await redis.connect()
    app.log.info('Redis connected')
  } catch (err) {
    app.log.error({ err }, 'Redis connection failed, continuing without Redis')
  }

  app.decorate('redis', redis)

  app.addHook('onClose', async () => {
    if (redis.status === 'ready') await redis.quit().catch(() => {})
    else redis.disconnect()
  })
})

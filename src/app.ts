import Fastify from 'fastify'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import multipart from '@fastify/multipart'
import formbody from '@fastify/formbody'

import { prismaPlugin } from './config/prisma'
import { redisPlugin } from './config/redis'
import { errorHandler } from './common/middleware/error-handler'
import { authRoutes } from './modules/auth/auth.routes'
import { chatRoutes } from './modules/chat/chat.routes'
import { whatsappRoutes } from './modules/whatsapp/whatsapp.routes'
import { dashboardRoutes } from './modules/dashboard/dashboard.routes'
import { reportsRoutes } from './modules/reports/reports.routes'
import { guestsRoutes } from './modules/guests/guests.routes'
import { hotelsRoutes } from './modules/hotels/hotels.routes'
import { aiRoutes } from './modules/ai/ai.routes'
import { ordersRoutes } from './modules/orders/orders.routes'
import { voiceRoutes } from './modules/voice/voice.routes'
import { reviewsRoutes } from './modules/reviews/reviews.routes'
import { safeSerializers } from './common/utils/log-safety'
import { publicRoutes } from './modules/public/public.routes'
import { onboardingRoutes } from './modules/onboarding/onboarding.routes'
import { knowledgeRoutes } from './modules/knowledge/knowledge.routes'
import { demoRoutes } from './modules/demo/demo.routes'
import { pmsRoutes } from './modules/pms/pms.routes'
import { realtimeRoutes } from './modules/realtime/events'
import { InboundPipeline } from './modules/chat/inbound'
import { AiService } from './modules/ai/ai.service'
import { privacyRoutes } from './modules/privacy/privacy.routes'
import { sessionGate } from './common/guards/auth.guard'
import { version } from '../package.json'

declare module 'fastify' {
  interface FastifyInstance {
    /** Gelen misafir mesajlarının işlendiği hat */
    inbound: InboundPipeline
  }
  interface FastifyRequest {
    /** İsteğin ayrıştırılmamış gövdesi — webhook imza doğrulaması için. */
    rawBody?: string
  }
}

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      // Hata nesnelerinden başlık/token temizleyen serileştirici (bkz. log-safety.ts).
      // Eskiden başarısız her Meta isteği Authorization başlığını loga yazıyordu.
      serializers: safeSerializers,
      transport:
        process.env.NODE_ENV === 'development'
          ? { target: 'pino-pretty', options: { colorize: true } }
          : undefined,
    },
    // X-Forwarded-For yalnızca kendi ağımızdaki vekilden (Caddy, panel) kabul
    // edilir. `true` iken herkes başlığa istediği IP'yi yazıp giriş denemesi
    // sınırını aşabiliyordu.
    trustProxy: process.env.TRUST_PROXY?.split(',') ?? ['loopback', 'linklocal', 'uniquelocal'],
    // Kapanışta açık canlı güncelleme bağlantıları beklenmesin
    forceCloseConnections: true,
  })

  // ── Plugins ──────────────────────────────────
  const production = process.env.NODE_ENV === 'production'
  // API sayfa sunmaz: yanlışlıkla HTML dönse bile tarayıcı hiçbir şey çalıştırmaz.
  // (Geliştirmede /docs sayfası için kapalı.)
  await app.register(helmet, {
    contentSecurityPolicy: production ? { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } : false,
    crossOriginResourcePolicy: { policy: 'same-site' },
  })

  await app.register(cors, {
    // Tarayıcıdan doğrudan yalnızca tanıtım sitesi gelir (demo randevusu); panel
    // kendi sunucusu üzerinden konuşur. Çerez kullanılmadığı için credentials kapalı.
    origin: [
      'https://stayline.net',
      'https://www.stayline.net',
      ...(process.env.CORS_ORIGIN?.split(',').map((o) => o.trim()).filter((o) => o && o !== '*') ?? []),
      ...(production ? [] : [/^http:\/\/(localhost|127\.0\.0\.1):\d+$/]),
    ],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })

  // ── İstek sınırı ─────────────────────────────
  // Anahtar: oturum açmış istekte KULLANICI, diğerlerinde IP.
  // Eskiden anahtar istemcinin gönderdiği `x-hotel-id` başlığıydı (her istekte
  // farklı değer yollayan sınıra hiç takılmıyordu), yoksa IP'ydi. Panel bütün
  // trafiği tek sunucudan ilettiği için IP anahtarı, bütün otellerin bütün
  // personelini dakikada TOPLAM 100 istekte birleştiriyordu.
  // Token imzası doğrulanır: uydurma token'larla yeni kova açılamaz.
  await app.register(rateLimit, {
    max: parseInt(process.env.RATE_LIMIT_MAX ?? '100'),
    timeWindow: parseInt(process.env.RATE_LIMIT_WINDOW_MS ?? '60000'),
    keyGenerator: (req) => {
      const header = req.headers.authorization
      if (header?.startsWith('Bearer ')) {
        try {
          const payload = app.jwt.verify<{ sub: string }>(header.slice(7))
          if (payload?.sub) return `user:${payload.sub}`
        } catch {
          /* geçersiz token: IP'ye düş */
        }
      }
      return `ip:${req.ip}`
    },
  })

  await app.register(jwt, {
    secret: process.env.JWT_SECRET!,
    sign: { expiresIn: process.env.JWT_EXPIRES_IN ?? '15m' },
  })

  // İlk girişte şifre değiştirmesi gereken oturumlar başka hiçbir uca erişemez
  // (bkz. auth.guard.ts → sessionGate). Bütün rotalardan önce eklenir.
  app.addHook('onRequest', sessionGate)

  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024 } }) // 25MB
  await app.register(formbody)

  // ── Ham gövde (Meta webhook imzası için) ─────
  // Meta, X-Hub-Signature-256 başlığını gövdenin BAYT BAYT halinden üretir.
  // Fastify JSON'u ayrıştırdıktan sonra yeniden stringify edersek boşluk/sıra
  // farkı yüzünden imza tutmaz. Bu yüzden ham metni ayrıştırmadan önce saklıyoruz.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (req, body: string, done) => {
      req.rawBody = body
      if (!body || body.trim().length === 0) return done(null, {})
      try {
        done(null, JSON.parse(body))
      } catch (err) {
        ;(err as Error & { statusCode?: number }).statusCode = 400
        done(err as Error, undefined)
      }
    },
  )

  // ── Database & Cache ─────────────────────────
  await app.register(prismaPlugin)
  await app.register(redisPlugin)

  app.decorate('inbound', new InboundPipeline(app, new AiService(app)))
  app.addHook('onClose', () => app.inbound.drain())

  // ── Swagger ──────────────────────────────────
  if (process.env.NODE_ENV !== 'production') {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'StayLine API',
          description: 'Hotel WhatsApp Management Platform',
          version,
        },
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
        security: [{ bearerAuth: [] }],
      },
    })

    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: { docExpansion: 'list', deepLinking: true },
    })
  }

  // ── Error Handler ────────────────────────────
  app.setErrorHandler(errorHandler)

  // ── Routes ───────────────────────────────────
  const prefix = process.env.API_PREFIX ?? '/api/v1'

  await app.register(authRoutes, { prefix: `${prefix}/auth` })
  await app.register(chatRoutes, { prefix: `${prefix}/chat` })
  await app.register(whatsappRoutes, { prefix: `${prefix}/whatsapp` })
  await app.register(dashboardRoutes, { prefix: `${prefix}/dashboard` })
  await app.register(reportsRoutes, { prefix: `${prefix}/reports` })
  await app.register(guestsRoutes, { prefix: `${prefix}/guests` })
  await app.register(hotelsRoutes, { prefix: `${prefix}/hotels` })
  await app.register(aiRoutes, { prefix: `${prefix}/ai` })
  await app.register(ordersRoutes, { prefix: `${prefix}/orders` })
  // NOT: reviewsRoutes daha once hic KAYDEDILMEMISTI — /reviews/analyze 404 veriyordu.
  await app.register(reviewsRoutes, { prefix: `${prefix}/reviews` })
  // Giriş ekranı için herkese açık uçlar (otel adı/logosu)
  await app.register(publicRoutes, { prefix: `${prefix}/public` })
  // WhatsApp bağlantısı (Embedded Signup)
  await app.register(onboardingRoutes, { prefix: `${prefix}/onboarding` })
  // Otel bilgileri (AI bilgi tabanı)
  await app.register(knowledgeRoutes, { prefix: `${prefix}/knowledge` })
  // Demo randevuları (stayline.net) + platform yönetimi
  await app.register(demoRoutes, { prefix: `${prefix}/demo` })
  // Kişisel veri başvuruları (KVKK m.11): dökümünü ver, kalıcı sil
  await app.register(privacyRoutes, { prefix: `${prefix}/privacy` })
  // Otel programı (PMS) bağlantısı
  await app.register(pmsRoutes, { prefix: `${prefix}/pms` })
  // Panelin canlı güncelleme akışı
  await app.register(realtimeRoutes, { prefix: `${prefix}/events` })
  // Sesli asistan (telefon) — JWT yok, x-voice-secret ile korunur
  await app.register(voiceRoutes, { prefix: `${prefix}/voice` })

  // ── Health Check ─────────────────────────────
  // Veritabanı yoksa 503: eskiden sunucu hiçbir isteğe cevap veremezken bile
  // "ok" diyordu. Redis olmadan çalışılabilir, o yüzden yalnızca bildirilir.
  app.get('/health', { config: { rateLimit: false } }, async (_request, reply) => {
    const within = (p: Promise<unknown>) =>
      Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000).unref())]).catch(() => false)
    const [database, redis] = await Promise.all([within(app.prisma.$queryRaw`SELECT 1`), within(app.redis.ping())])
    return reply.status(database ? 200 : 503).send({ status: database ? 'ok' : 'down', database, redis, version, timestamp: new Date().toISOString() })
  })

  return app
}

import { randomBytes } from 'node:crypto'
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireRole } from '../../common/guards/auth.guard'
import { createError } from '../../common/utils/errors'
import { encryptSecret } from '../../common/utils/secrets'
import { audit } from '../../common/guards/tenant'
import { CONNECTORS, connectorByKey } from './connectors'
import { FIELD_NAMES, rowToStay } from './pick'
import { fetchStays, hashKey, readSecrets, reasonOf, receivePush, syncNow } from './sync.service'
import { PmsError, Stay, staySchema } from './types'

const bodySchema = z.object({
  provider: z.string(),
  isEnabled: z.boolean().default(true),
  syncMinutes: z.number().int().min(5).max(1440).default(10),
  values: z.record(z.string(), z.union([z.string().max(2000), z.record(z.string(), z.string().max(200))])).default({}),
})

const admin = { preHandler: requireRole('HOTEL_ADMIN', 'SUPER_ADMIN') }

/** Formdaki değerleri gizli / gizli olmayan diye ayırır. Boş gizli alan = "değiştirme". */
function split(provider: string, values: Record<string, unknown>, oldSecrets: Record<string, string>) {
  const connector = connectorByKey(provider)
  if (!connector) throw createError(400, 'Bilinmeyen bağlantı türü')
  const config: Record<string, unknown> = {}
  const secrets: Record<string, string> = {}
  for (const f of connector.fields) {
    const v = values[f.key]
    if (f.secret) {
      const s = typeof v === 'string' && v.trim() ? v.trim() : oldSecrets[f.key]
      if (s) secrets[f.key] = s
    } else if (f.type === 'mapping') {
      const m = Object.entries((v ?? {}) as Record<string, string>)
        .filter(([k, x]) => (FIELD_NAMES as readonly string[]).includes(k) && typeof x === 'string' && x.trim())
        .map(([k, x]) => [k, x.trim()])
      if (m.length) config.mapping = Object.fromEntries(m)
    } else if (typeof v === 'string' && v.trim()) config[f.key] = v.trim()
  }
  return { connector, config, secrets }
}

const mask = (p: string | undefined) => (p ? `${p.slice(0, 4)}•••${p.slice(-2)}` : null)

export async function pmsRoutes(app: FastifyInstance) {
  const view = async (hotelId: string) => {
    const c = await app.prisma.pmsConnection.findUnique({ where: { hotelId } })
    if (!c) return null
    let secretKeys: string[] = []
    try {
      secretKeys = Object.keys(readSecrets(c))
    } catch {
      /* çözülemeyen sır: panelde "girilmemiş" görünür */
    }
    const { id: _i, secrets: _s, pushKeyHash, hotelId: _h, ...rest } = c
    return { ...rest, secretKeys, hasPushKey: Boolean(pushKeyHash) }
  }

  app.get('/', { ...admin, schema: { tags: ['PMS'], summary: 'PMS connection and available connectors' } }, async (request) => ({
    connection: await view(request.user.hotelId),
    connectors: CONNECTORS.map(({ fetch: _f, ...c }) => c),
    fieldNames: FIELD_NAMES,
  }))

  app.put('/', { ...admin, schema: { tags: ['PMS'], summary: 'Save the PMS connection' } }, async (request) => {
    const { hotelId } = request.user
    const body = bodySchema.parse(request.body)
    const old = await app.prisma.pmsConnection.findUnique({ where: { hotelId } })
    const sameProvider = old?.provider === body.provider
    let oldSecrets: Record<string, string> = {}
    if (old && sameProvider) {
      try {
        oldSecrets = readSecrets(old)
      } catch {
        /* yeniden girilecek */
      }
    }
    const { connector, config, secrets } = split(body.provider, body.values, oldSecrets)
    // Adres değiştiyse eski sır yeni adrese kendiliğinden gönderilmez
    const oldConfig = (old?.config ?? {}) as Record<string, unknown>
    if (sameProvider) {
      for (const f of connector.fields.filter((x) => x.type === 'url')) {
        if (hostOf(oldConfig[f.key]) === hostOf(config[f.key])) continue
        for (const s of connector.fields.filter((x) => x.secret)) if (!String(body.values[s.key] ?? '').trim()) delete secrets[s.key]
      }
    }
    const missing = connector.fields.find((f) => f.required && !(f.secret ? secrets[f.key] : config[f.key]))
    if (missing) throw createError(400, `${missing.label} girilmeli`)

    const data = {
      provider: body.provider, isEnabled: body.isEnabled, syncMinutes: body.syncMinutes, config: config as object,
      secrets: Object.keys(secrets).length ? encryptSecret(JSON.stringify(secrets)) : null,
    }
    await app.prisma.pmsConnection.upsert({
      where: { hotelId },
      create: { hotelId, ...data },
      // Tür değişince eşitleme baştan başlar (ilk turda toplu karşılama gitmesin)
      update: { ...data, ...(!sameProvider && { lastOkAt: null, lastSyncAt: null, lastStatus: null, lastMessage: null, lastResult: undefined, pushKeyHash: null }) },
    })
    await audit(app, request, { hotelId, action: 'PMS_CONNECTION_SAVED', entity: 'PmsConnection', entityId: hotelId, newValue: { provider: body.provider, isEnabled: body.isEnabled } })
    return view(hotelId)
  })

  app.delete('/', { ...admin, schema: { tags: ['PMS'], summary: 'Remove the PMS connection' } }, async (request) => {
    const { hotelId } = request.user
    await app.prisma.pmsConnection.deleteMany({ where: { hotelId } })
    await audit(app, request, { hotelId, action: 'PMS_CONNECTION_REMOVED', entity: 'PmsConnection', entityId: hotelId })
    return { message: 'Bağlantı kaldırıldı' }
  })

  // Hiçbir şey kaydetmeden dener; alanların doğru okunduğu görülsün diye
  // ilk birkaç kayıt (telefonu maskeli) döner.
  app.post('/test', { ...admin, config: { rateLimit: { max: 20, timeWindow: 60_000 } }, schema: { tags: ['PMS'], summary: 'Try the saved PMS connection' } }, async (request) => {
    const conn = await app.prisma.pmsConnection.findUnique({ where: { hotelId: request.user.hotelId } })
    if (!conn) throw createError(404, 'Önce bağlantıyı kaydedin')
    try {
      const { stays, warnings } = await fetchStays(app, conn)
      const share = (f: (s: Stay) => unknown) => stays.filter(f).length
      return {
        ok: true, total: stays.length, warnings,
        inHouse: share((s) => s.status === 'IN_HOUSE'), withPhone: share((s) => s.phone), withRoom: share((s) => s.roomNumber),
        sample: stays.slice(0, 5).map((s) => ({
          name: [s.firstName, s.lastName].filter(Boolean).join(' ') || null, room: s.roomNumber ?? null, phone: mask(s.phone),
          checkIn: s.checkIn ?? null, checkOut: s.checkOut ?? null, status: s.status,
        })),
      }
    } catch (err) {
      if (!(err instanceof PmsError)) request.log.error({ err }, 'PMS denemesi başarısız')
      return { ok: false, message: reasonOf(err) }
    }
  })

  app.post('/sync', { ...admin, config: { rateLimit: { max: 10, timeWindow: 60_000 } }, schema: { tags: ['PMS'], summary: 'Sync now' } }, async (request) => {
    const conn = await app.prisma.pmsConnection.findUnique({ where: { hotelId: request.user.hotelId } })
    if (!conn) throw createError(404, 'PMS bağlantısı yok')
    try {
      return await syncNow(app, conn)
    } catch (err) {
      throw createError(502, reasonOf(err))
    }
  })

  app.post('/push-key', { ...admin, schema: { tags: ['PMS'], summary: 'Create a new push key' } }, async (request) => {
    const { hotelId } = request.user
    const key = `slp_${randomBytes(24).toString('base64url')}`
    const { count } = await app.prisma.pmsConnection.updateMany({ where: { hotelId, provider: 'PUSH' }, data: { pushKeyHash: hashKey(key) } })
    if (!count) throw createError(400, 'Önce "PMS bize göndersin" bağlantısını kaydedin')
    await audit(app, request, { hotelId, action: 'PMS_PUSH_KEY_CREATED', entity: 'PmsConnection', entityId: hotelId })
    return { key } // yalnızca bir kez gösterilir
  })

  // PMS'in kendisinin yolladığı veriler. Oturum yerine x-api-key ister.
  app.post('/push', {
    config: { rateLimit: { max: 60, timeWindow: 60_000 } },
    bodyLimit: 5 * 1024 * 1024,
    schema: { tags: ['PMS'], summary: 'Receive stays from the PMS (x-api-key)' },
    handler: async (request, reply) => {
      const key = request.headers['x-api-key']
      const conn =
        typeof key === 'string' && key.length > 20
          ? await app.prisma.pmsConnection.findUnique({ where: { pushKeyHash: hashKey(key) }, include: { hotel: { select: { isActive: true } } } })
          : null
      if (!conn || conn.provider !== 'PUSH' || !conn.hotel.isActive) throw createError(401, 'Geçersiz anahtar')
      if (!conn.isEnabled) throw createError(409, 'Bağlantı kapalı')

      const body = request.body as { stays?: unknown; complete?: unknown }
      const rows = Array.isArray(request.body) ? (request.body as unknown[]) : Array.isArray(body?.stays) ? (body.stays as unknown[]) : null
      if (!rows) throw createError(400, '"stays" listesi gerekli')
      if (rows.length > 5000) throw createError(400, 'Bir seferde en fazla 5000 kayıt')

      const stays: Stay[] = []
      const rejected: { index: number; reason: string }[] = []
      rows.forEach((row, index) => {
        const strict = staySchema.safeParse(row)
        // Kendi biçimimiz değilse yaygın alan adlarından okunur
        const named = strict.success && (strict.data.firstName || strict.data.lastName)
        const stay = named ? strict.data : (rowToStay(row, 'IN_HOUSE') ?? (strict.success ? strict.data : null))
        if (stay) stays.push(stay)
        else if (rejected.length < 50) rejected.push({ index, reason: strict.error!.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') })
      })
      try {
        const complete = body.complete === true && rejected.length === 0
        const result = await receivePush(app, conn, { stays, complete, warnings: rejected.length ? [`${rejected.length} kayıt okunamadı`] : [] })
        return reply.send({ ...result, rejected })
      } catch (err) {
        throw createError(err instanceof PmsError ? 409 : 500, reasonOf(err))
      }
    },
  })
}

function hostOf(u: unknown): string {
  try {
    return new URL(String(u)).host
  } catch {
    return ''
  }
}

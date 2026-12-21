import { createHash } from 'node:crypto'
import { FastifyInstance } from 'fastify'
import { Prisma } from '@prisma/client'
import { decryptSecret } from '../../common/utils/secrets'
import { dateOnly, endOfStay, localClock } from '../../common/utils/time'
import { normalizePhone, waIdFromPhone } from '../../common/utils/phone'
import { linkConversations } from '../guests/guest-match'
import { maybeSendWelcome } from '../guests/welcome.service'
import { publish } from '../realtime/events'
import { connectorByKey } from './connectors'
import { FetchResult, PmsError, Stay } from './types'

// ─────────────────────────────────────────────────────────────
// PMS EŞİTLEME
// Otel programındaki konaklamaları misafir kayıtlarına işler. Elle girilen
// misafirlere dokunulmaz; PMS'in boş bıraktığı alan mevcut bilgiyi silmez.
// ─────────────────────────────────────────────────────────────

export interface SyncResult {
  received: number
  created: number
  updated: number
  checkedOut: number
  withoutPhone: number
  phoneConflicts: number
  warnings: string[]
}

type Conn = NonNullable<Awaited<ReturnType<FastifyInstance['prisma']['pmsConnection']['findUnique']>>>

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')

export function readSecrets(conn: Pick<Conn, 'secrets'>): Record<string, string> {
  if (!conn.secrets) return {}
  try {
    return JSON.parse(decryptSecret(conn.secrets))
  } catch {
    throw new PmsError('Kayıtlı bağlantı bilgileri çözülemedi; bilgileri yeniden girin')
  }
}

const COUNTRY_LANG: Record<string, string> = {
  TR: 'tr', TUR: 'tr', DE: 'de', DEU: 'de', GER: 'de', AT: 'de', AUT: 'de', RU: 'ru', RUS: 'ru', BY: 'ru', KZ: 'ru',
  GB: 'en', GBR: 'en', UK: 'en', US: 'en', USA: 'en', IE: 'en', FR: 'fr', FRA: 'fr', NL: 'nl', NLD: 'nl', PL: 'pl', POL: 'pl',
  UA: 'uk', UKR: 'uk', IT: 'it', ES: 'es',
}
const languageOf = (s: Stay) => {
  const l = s.language?.toLowerCase().match(/^[a-z]{2}(?![a-z])/)?.[0]
  return l ?? COUNTRY_LANG[s.nationality?.toUpperCase() ?? '']
}

function cleanPhone(raw: string | undefined): string | null {
  if (!raw) return null
  const p = normalizePhone(raw.split(/[;,/]/)[0])
  const digits = p.replace(/\D/g, '')
  // 0000000000, 1111111111 gibi yer tutucular numara değildir
  return digits.length >= 10 && digits.length <= 15 && !/(\d)\1{7}/.test(digits) ? p : null
}

const running = new Set<string>()

export async function applyStays(
  app: FastifyInstance, hotelId: string, source: string, data: FetchResult, opts: { firstSync: boolean },
): Promise<SyncResult> {
  const r: SyncResult = { received: data.stays.length, created: 0, updated: 0, checkedOut: 0, withoutPhone: 0, phoneConflicts: 0, warnings: [...data.warnings] }
  const [existing, roomRows] = await Promise.all([
    app.prisma.guest.findMany({ where: { hotelId, pmsSource: source } }),
    app.prisma.room.findMany({ where: { hotelId }, select: { id: true, number: true } }),
  ])
  const byExternal = new Map(existing.map((g) => [g.externalId, g]))
  const bare = (n: string) => n.replace(/^0+(?=\d)/, '').toUpperCase()
  const rooms = new Map(roomRows.map((x) => [bare(x.number), x.id]))
  const current = new Set(data.stays.filter((s) => s.status === 'IN_HOUSE' || s.status === 'RESERVED').map((s) => s.externalId))
  const now = new Date()
  const welcome: string[] = []

  const roomIdFor = async (number: string | undefined) => {
    if (!number) return null
    const hit = rooms.get(bare(number))
    if (hit) return hit
    const room = await app.prisma.room.create({ data: { hotelId, number } })
    rooms.set(bare(number), room.id)
    return room.id
  }

  // Önce çıkışlar: aynı odaya/numaraya yeni giren misafirle çakışmasın
  const order = { CHECKED_OUT: 0, CANCELLED: 0, IN_HOUSE: 1, RESERVED: 2 }
  for (const stay of [...data.stays].sort((a, b) => order[a.status] - order[b.status])) {
    try {
      let guest = byExternal.get(stay.externalId)

      if (stay.status === 'CHECKED_OUT' || stay.status === 'CANCELLED') {
        if (guest && (guest.isActive || guest.pmsStatus !== stay.status)) {
          await app.prisma.guest.update({ where: { id: guest.id }, data: { isActive: false, roomId: null, pmsStatus: stay.status } })
          r.checkedOut++
        }
        continue
      }

      let phone = cleanPhone(stay.phone)
      if (phone) {
        const owner = await app.prisma.guest.findUnique({ where: { hotelId_phone: { hotelId, phone } } })
        if (owner && owner.id !== guest?.id) {
          const ownerStays =
            owner.pmsSource === source && owner.externalId !== null
              ? current.has(owner.externalId)
              : owner.isActive && owner.checkOutDate !== null && owner.checkOutDate > now && Boolean(guest)
          if (ownerStays) {
            // Aynı numara iki rezervasyonda (aile, acenta numarası): ilk kayıtta kalır
            phone = null
            r.phoneConflicts++
          } else if (!guest) {
            guest = owner // önceki konaklamasından tanıdığımız misafir (ya da elle girilmiş kaydı)
          } else {
            await app.prisma.guest.update({ where: { id: owner.id }, data: { phone: null } })
            await app.prisma.conversation.updateMany({ where: { hotelId, waContactId: waIdFromPhone(phone), guestId: owner.id }, data: { guestId: null } })
          }
        }
      }

      const sameStay = guest?.externalId === stay.externalId
      // Daha önce bizim eklediğimiz kaydın konaklaması mı, elle girilmiş aynı konaklama mı?
      const newVisit = Boolean(guest) && !sameStay && !(guest!.isActive && guest!.pmsSource === null)
      const wasInHouse = sameStay && guest?.pmsStatus === 'IN_HOUSE'
      const roomId = await roomIdFor(stay.roomNumber)
      const lang = languageOf(stay)

      const next: Prisma.GuestUncheckedUpdateInput = {
        externalId: stay.externalId, pmsSource: source, pmsStatus: stay.status, isActive: true,
        ...(stay.firstName && { firstName: stay.firstName }),
        ...(stay.lastName && { lastName: stay.lastName }),
        ...(phone && { phone }),
        ...(stay.email && { email: stay.email }),
        ...(stay.nationality && { nationality: stay.nationality }),
        ...(stay.agency && { agencyName: stay.agency }),
        ...(stay.reservationNo && { reservationNo: stay.reservationNo }),
        ...(stay.vip !== undefined && { isVip: stay.vip }),
        ...((roomId || newVisit) && { roomId }),
        ...((stay.checkIn || newVisit) && { checkInDate: stay.checkIn ?? null }),
        ...((stay.checkOut || newVisit) && { checkOutDate: stay.checkOut ? endOfStay(stay.checkOut) : null }),
        ...(newVisit && { welcomeSentAt: null }),
      }

      let saved: { id: string; firstName: string; lastName: string; phone: string | null; welcomeSentAt: Date | null }
      if (!guest) {
        saved = await app.prisma.guest.create({
          data: { ...(next as Prisma.GuestUncheckedCreateInput), hotelId, firstName: stay.firstName ?? 'Misafir', lastName: stay.lastName ?? '', language: lang ?? 'tr' },
        })
        r.created++
      } else {
        const changed = Object.entries(next).some(([k, v]) => {
          const old = (guest as any)[k]
          return v instanceof Date ? old?.getTime?.() !== v.getTime() : old !== v
        })
        saved = changed ? await app.prisma.guest.update({ where: { id: guest.id }, data: next }) : guest
        if (changed) r.updated++
      }
      byExternal.set(stay.externalId, { ...(guest ?? {}), ...saved } as (typeof existing)[number])
      if (!saved.phone) r.withoutPhone++
      else await linkConversations(app, hotelId, saved)

      // Refakatçiler yalnızca kayıt yeni açıldığında eklenir; elle düzenlenen ezilmez
      if (stay.companions?.length && !sameStay) {
        await app.prisma.guestCompanion.deleteMany({ where: { guestId: saved.id } })
        await app.prisma.guestCompanion.createMany({
          data: stay.companions
            .filter((c) => c.firstName || c.lastName)
            .map((c) => ({ guestId: saved.id, firstName: c.firstName ?? c.lastName!, lastName: c.firstName ? (c.lastName ?? null) : null, phone: cleanPhone(c.phone) })),
        })
      }

      // Karşılama yalnızca YENİ giriş yapana. İlk eşitlemede oteldeki herkese
      // aynı anda (ücretli) mesaj gitmesin.
      const recentArrival = !stay.checkIn || now.getTime() - stay.checkIn.getTime() < 2 * 86_400_000
      if (stay.status === 'IN_HOUSE' && !wasInHouse && !opts.firstSync && recentArrival && saved.phone && !saved.welcomeSentAt) welcome.push(saved.id)
    } catch (err) {
      app.log.error({ err, hotelId, externalId: stay.externalId }, 'PMS kaydı işlenemedi')
      if (r.warnings.length < 10) r.warnings.push(`${stay.externalId} numaralı rezervasyon işlenemedi`)
    }
  }

  // Tam listede artık olmayan konaklayan, çıkış yapmıştır
  if (data.complete) {
    const today = dateOnly(localClock(now).date)
    const inHouse = existing.filter((g) => g.isActive && g.pmsStatus === 'IN_HOUSE')
    const gone = inHouse.filter((g) => !current.has(g.externalId!))
    const due = gone.filter((g) => g.checkOutDate && g.checkOutDate < today)
    const early = gone.filter((g) => !due.includes(g))
    const listedInHouse = data.stays.some((s) => s.status === 'IN_HOUSE')
    // PMS arızasında boş ya da yarım liste gelebilir: oteli boşaltma
    const suspicious = early.length > 0 && (!listedInHouse || (early.length >= 10 && early.length > inHouse.length * 0.7))
    if (suspicious) r.warnings.push(`Listede ${early.length} konaklayan görünmüyor; liste eksik olabileceği için çıkışları yapılmadı`)
    const leaving = suspicious ? due : gone
    if (leaving.length) {
      await app.prisma.guest.updateMany({ where: { id: { in: leaving.map((g) => g.id) } }, data: { isActive: false, roomId: null, pmsStatus: 'CHECKED_OUT' } })
      r.checkedOut += leaving.length
    }
  }

  if (r.created + r.updated + r.checkedOut > 0) publish(hotelId, { type: 'guest', reason: 'sync' })
  for (const id of welcome) {
    const g = await app.prisma.guest.findUnique({ where: { id } })
    if (g) await maybeSendWelcome(app, hotelId, g)
  }
  return r
}

export async function fetchStays(app: FastifyInstance, conn: Pick<Conn, 'hotelId' | 'provider' | 'config' | 'secrets'>): Promise<FetchResult> {
  const connector = connectorByKey(conn.provider)
  if (!connector?.fetch) throw new PmsError('Bu bağlantı türü veri çekmez; PMS veriyi kendisi gönderir')
  const [hotel, known] = await Promise.all([
    app.prisma.hotel.findUnique({ where: { id: conn.hotelId }, select: { timezone: true } }),
    app.prisma.guest.findMany({ where: { hotelId: conn.hotelId, pmsSource: conn.provider, phone: { not: null } }, select: { externalId: true } }),
  ])
  const withPhone = new Set(known.map((g) => g.externalId))
  return connector.fetch({
    config: (conn.config ?? {}) as Record<string, any>,
    secrets: readSecrets(conn),
    timezone: hotel?.timezone ?? 'Europe/Istanbul',
    hasPhone: (id) => withPhone.has(id),
  })
}

export const reasonOf = (err: unknown) => (err instanceof PmsError ? err.message : 'Beklenmeyen hata; kayıtlara bakın')

async function record(app: FastifyInstance, conn: Conn, work: () => Promise<SyncResult>): Promise<SyncResult> {
  if (running.has(conn.hotelId)) throw new PmsError('Eşitleme zaten sürüyor')
  running.add(conn.hotelId)
  const lastSyncAt = new Date()
  try {
    const result = await work()
    await app.prisma.pmsConnection.update({
      where: { id: conn.id },
      data: {
        lastSyncAt, lastOkAt: new Date(), lastStatus: result.warnings.length ? 'WARN' : 'OK',
        lastMessage: result.warnings[0] ?? null, lastResult: result as unknown as Prisma.InputJsonValue,
      },
    })
    return result
  } catch (err) {
    app.log.warn({ hotelId: conn.hotelId, provider: conn.provider, reason: (err as Error).message }, 'PMS eşitlemesi başarısız')
    await app.prisma.pmsConnection.updateMany({ where: { id: conn.id }, data: { lastSyncAt, lastStatus: 'ERROR', lastMessage: reasonOf(err) } })
    throw err
  } finally {
    running.delete(conn.hotelId)
  }
}

export const syncNow = (app: FastifyInstance, conn: Conn) =>
  record(app, conn, async () => applyStays(app, conn.hotelId, conn.provider, await fetchStays(app, conn), { firstSync: !conn.lastOkAt }))

export const receivePush = (app: FastifyInstance, conn: Conn, data: FetchResult) =>
  record(app, conn, () => applyStays(app, conn.hotelId, conn.provider, data, { firstSync: !conn.lastOkAt }))

/** Zamanı gelen otelleri sırayla eşitler (her dakika çağrılır). */
export async function runDuePmsSyncs(app: FastifyInstance): Promise<void> {
  const conns = await app.prisma.pmsConnection.findMany({ where: { isEnabled: true, provider: { not: 'PUSH' }, hotel: { isActive: true } } })
  for (const conn of conns) {
    if (running.has(conn.hotelId)) continue
    if (conn.lastSyncAt && Date.now() - conn.lastSyncAt.getTime() < conn.syncMinutes * 60_000 - 5_000) continue
    await syncNow(app, conn).catch(() => {}) // hata bağlantı kaydına yazıldı
  }
}

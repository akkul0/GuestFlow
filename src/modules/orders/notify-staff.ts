import { FastifyInstance } from 'fastify'
import { cleanPhone, fallbackPhoneFor, getOnShiftUsers } from '../../common/utils/on-shift'
import { safeTimeZone } from '../../common/utils/time'
import { raiseAlertInBackground } from '../../common/utils/alerts'
import { GraphError, sendButtons, sendImage, sendTemplate, uploadMedia, WaAccount } from '../whatsapp/graph'

// ─────────────────────────────────────────────────────────────
// PERSONEL BİLDİRİMİ
//
// WhatsApp, son 24 saatte otelin numarasına yazmamış kişiye serbest metin
// İLETMEZ; Meta isteği önce kabul eder, sonra sessizce "failed" (131047) der.
// Eski kodda bu durumda personel hiç haber almıyor, logda da görünmüyordu.
// Şimdi gönderilen bildirimin kimliği saklanır; "failed" gelirse otelin
// onaylı personel şablonu gönderilir, şablon yoksa yöneticiye alarm verilir.
// ─────────────────────────────────────────────────────────────

const STAFF_KEY = (wamid: string) => `staffmsg:${wamid}`
const STAFF_TTL = 2 * 24 * 3600

interface StaffMessage {
  hotelId: string
  to: string
  room: string
  text: string
}

type HotelAccount = WaAccount & {
  id: string
  name: string
  timezone: string
  staffTemplateName: string | null
  staffTemplateLang: string | null
}

const hotelSelect = {
  id: true, name: true, timezone: true, waAccessToken: true, waPhoneNumberId: true, staffTemplateName: true, staffTemplateLang: true,
} as const

async function recipientsFor(app: FastifyInstance, hotelId: string, departmentId: string | null, withManagers: boolean): Promise<string[]> {
  const phones = new Set<string>()
  const add = (raw: string | null | undefined) => {
    const p = cleanPhone(raw)
    if (p) phones.add(p)
  }
  if (withManagers) {
    const managers = await app.prisma.user.findMany({
      where: { hotelId, isActive: true, role: { in: ['HOTEL_ADMIN', 'MANAGER'] }, whatsappPhone: { not: null } },
      select: { whatsappPhone: true },
    })
    managers.forEach((m) => add(m.whatsappPhone))
  }
  if (departmentId) (await getOnShiftUsers(app, hotelId, departmentId)).forEach((u) => add(u.whatsappPhone))
  if (!phones.size) add(await fallbackPhoneFor(app, hotelId))
  return [...phones]
}

async function deliver(
  app: FastifyInstance, hotel: HotelAccount, to: string, body: string, orderId: string, info: { room: string; text: string },
): Promise<boolean> {
  const remember = (wamid: string | null) =>
    wamid && app.redis.set(STAFF_KEY(wamid), JSON.stringify({ hotelId: hotel.id, to, ...info } satisfies StaffMessage), 'EX', STAFF_TTL).catch(() => {})
  try {
    await remember(
      await sendButtons(hotel, to, body, [
        { id: `order:ACKNOWLEDGED:${orderId}`, title: 'Aldım' },
        { id: `order:DONE:${orderId}`, title: 'Tamamlandı' },
      ]),
    )
    return true
  } catch (err) {
    if (err instanceof GraphError && err.code === 131047) return sendStaffTemplate(app, hotel, to, info)
    app.log.error({ err }, 'Personel bildirimi Meta tarafından reddedildi')
    return false
  }
}

async function sendStaffTemplate(app: FastifyInstance, hotel: HotelAccount, to: string, info: { room: string; text: string }): Promise<boolean> {
  if (!hotel.staffTemplateName) {
    raiseAlertInBackground(app, {
      key: `staff-window:${hotel.id}`,
      title: 'Personele WhatsApp bildirimi ulaşmıyor',
      detail:
        'Personel son 24 saatte otelin WhatsApp numarasına yazmadığı için bildirim iletilmedi. ' +
        'Çözüm: Ayarlar → Personel bildirim şablonu alanına Meta onaylı bir şablon girin ya da vardiya başında personel numaraya kısa bir mesaj atsın.',
      hotelId: hotel.id,
    })
    return false
  }
  try {
    await sendTemplate(hotel, to, hotel.staffTemplateName, hotel.staffTemplateLang ?? 'tr', [info.room, info.text])
    return true
  } catch (err) {
    app.log.error({ err, template: hotel.staffTemplateName }, 'Personel şablonu gönderilemedi')
    return false
  }
}

/** Meta, bildirimi "24 saat dışı" diye geri çevirdiyse şablonla tekrar gönder. */
export async function retryStaffMessage(app: FastifyInstance, wamid: string): Promise<void> {
  const raw = await app.redis.get(STAFF_KEY(wamid)).catch(() => null)
  if (!raw) return
  await app.redis.del(STAFF_KEY(wamid)).catch(() => {})
  const msg = JSON.parse(raw) as StaffMessage
  const hotel = await app.prisma.hotel.findUnique({ where: { id: msg.hotelId }, select: hotelSelect })
  if (hotel) await sendStaffTemplate(app, hotel, msg.to, msg)
}

export async function notifyNewOrder(
  app: FastifyInstance, orderId: string, image: { data: Buffer; mimeType: string } | null,
): Promise<void> {
  await notifyOrder(app, orderId, { image, escalatedAfterMin: null })
}

export async function notifyEscalation(app: FastifyInstance, orderId: string, waitedMin: number): Promise<void> {
  await notifyOrder(app, orderId, { image: null, escalatedAfterMin: waitedMin })
}

async function notifyOrder(
  app: FastifyInstance, orderId: string, opts: { image: { data: Buffer; mimeType: string } | null; escalatedAfterMin: number | null },
): Promise<void> {
  const order = await app.prisma.order.findUnique({
    where: { id: orderId },
    include: { hotel: { select: hotelSelect }, department: { select: { name: true } }, guest: { select: { firstName: true, lastName: true } } },
  })
  if (!order) return
  const hotel = order.hotel
  if (!hotel.waAccessToken || !hotel.waPhoneNumberId) return

  const to = await recipientsFor(app, hotel.id, order.departmentId, opts.escalatedAfterMin !== null)
  if (!to.length) {
    app.log.warn({ orderId, department: order.departmentKey }, 'Bildirim alıcısı yok: vardiyada kimse yok ve yedek numara tanımsız')
    return
  }

  const time = order.createdAt.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: safeTimeZone(hotel.timezone) })
  const room = order.roomNumber ?? 'Bilinmiyor'
  const title =
    opts.escalatedAfterMin !== null
      ? `⏰ ${opts.escalatedAfterMin} dakikadır bekleyen talep`
      : order.urgency === 'HIGH' ? '🔴 ACİL talep' : order.source === 'PHONE' ? '📞 Yeni talep (telefon)' : '🛎️ Yeni talep'
  const body = [
    `*${title}*`,
    '',
    `Oda: *${room}*`,
    `Talep: ${order.requestText}`,
    order.guest ? `Misafir: ${order.guest.firstName} ${order.guest.lastName}` : null,
    `Departman: ${order.department?.name ?? 'Belirsiz'} · ${time}`,
  ].filter((l) => l !== null).join('\n')

  const results = await Promise.all(to.map((t) => deliver(app, hotel, t, body, orderId, { room, text: order.requestText })))

  // Misafirin fotoğrafı: Meta'nın geçici bağlantısı üçüncü kişiye açılmaz,
  // bu yüzden dosya otelin numarasına yüklenip kimliğiyle gönderilir.
  if (opts.image?.mimeType.startsWith('image/') && results.some(Boolean)) {
    const mediaId = await uploadMedia(hotel, opts.image.data, opts.image.mimeType).catch(() => null)
    if (mediaId) {
      await Promise.all(to.filter((_, i) => results[i]).map((t) => sendImage(hotel, t, mediaId, `Oda ${room}`).catch(() => null)))
    }
  }
}

import { FastifyInstance } from 'fastify'
import { cleanPhone } from '../../common/utils/on-shift'
import { sendText } from '../whatsapp/graph'
import { OrderStatusValue, setOrderStatus } from './order.service'

// ─────────────────────────────────────────────────────────────
// PERSONELDEN GELEN MESAJ
// Personel de otelin numarasına yazar (bildirimdeki "Aldım" düğmesi ya da
// 24 saat penceresini açmak için kısa bir mesaj). Eskiden personel misafir
// sanılıyor, sohbet açılıyor ve yapay zekâ ona cevap yazıyordu.
// ─────────────────────────────────────────────────────────────

const LABEL: Partial<Record<OrderStatusValue, string>> = { ACKNOWLEDGED: 'üzerinize alındı', DONE: 'tamamlandı olarak işaretlendi' }

/** true: mesaj personeldendi ve ele alındı. */
export async function handleStaffMessage(
  app: FastifyInstance, hotelId: string, fromWaId: string, buttonId: string | null,
): Promise<boolean> {
  const staff = (
    await app.prisma.user.findMany({
      where: { hotelId, isActive: true, whatsappPhone: { not: null } },
      select: { id: true, firstName: true, whatsappPhone: true, role: true, departmentId: true },
    })
  ).find((u) => cleanPhone(u.whatsappPhone) === fromWaId)
  if (!staff) return false

  const hotel = await app.prisma.hotel.findUnique({
    where: { id: hotelId }, select: { waAccessToken: true, waPhoneNumberId: true },
  })
  const say = (text: string) =>
    hotel ? sendText(hotel, fromWaId, text).catch((err) => app.log.warn({ err }, 'Personele yanıt gönderilemedi')) : null

  const match = buttonId?.match(/^order:(ACKNOWLEDGED|DONE):([0-9a-f-]{36})$/)
  if (match) {
    const status = match[1] as OrderStatusValue
    const order = await app.prisma.order.findFirst({
      where: {
        id: match[2], hotelId, deletedAt: null,
        ...(staff.role === 'ORDER_TAKER' ? { departmentId: staff.departmentId ?? '__YOK__' } : {}),
      },
    })
    if (!order) await say('Bu talep bulunamadı ya da silinmiş.')
    else if (['DONE', 'CANCELLED'].includes(order.status)) await say('Bu talep zaten kapatılmış.')
    else {
      await setOrderStatus(app, order, status, staff.id)
      await say(`✅ Oda ${order.roomNumber ?? '?'} — "${order.requestText}" ${LABEL[status]}.`)
    }
    return true
  }

  await say(`Merhaba ${staff.firstName}, talep bildirimleriniz 24 saat açık. Talepleri bildirimdeki düğmelerle ya da panelden yönetebilirsiniz. Asistanı misafir gibi denemek için "misafir" yazın.`)
  return true
}

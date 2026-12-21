import { FastifyInstance } from 'fastify'
import { publish } from '../realtime/events'
import { notifyNewOrder } from './notify-staff'
import { slaTimestampsFor } from './sla-stamps'

// ─────────────────────────────────────────────────────────────
// TALEP AÇMA VE GÜNCELLEME — tek yer
// WhatsApp, telefon ve elle açılan talepler buradan geçer. Bildirim, canlı
// güncelleme ve mükerrer kilidi hiçbirinde unutulmaz.
// ─────────────────────────────────────────────────────────────

export type OrderStatusValue = 'OPEN' | 'ACKNOWLEDGED' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED'

export interface NewOrder {
  hotelId: string
  text: string
  /** Departman anahtarı (HOUSEKEEPING…) ya da OTHER */
  departmentKey: string
  urgency: 'LOW' | 'MEDIUM' | 'HIGH'
  roomNumber: string | null
  guestId?: string | null
  conversationId?: string | null
  source: 'WHATSAPP' | 'PHONE' | 'MANUAL'
  isRequest: boolean
  isComplaint: boolean
  category?: string
  note?: string | null
  /** Misafirin gönderdiği fotoğraf; personele de iletilir */
  image?: { data: Buffer; mimeType: string } | null
}

const DUPLICATE_WINDOW_MS = 5 * 60_000
const fold = (s: string) => s.toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export interface CreatedOrder {
  id: string
  text: string
  departmentId: string | null
  departmentName: string | null
  duplicate: boolean
}

export async function createOrder(app: FastifyInstance, o: NewOrder): Promise<CreatedOrder> {
  const department = await app.prisma.department.findFirst({
    where: { hotelId: o.hotelId, key: o.departmentKey, isActive: true },
    select: { id: true, key: true, name: true },
  })

  if (o.source !== 'MANUAL' && (o.guestId || o.roomNumber || o.conversationId)) {
    const recent = await app.prisma.order.findMany({
      where: {
        hotelId: o.hotelId,
        deletedAt: null,
        isRequest: o.isRequest,
        status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
        createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
        OR: [
          ...(o.conversationId ? [{ conversationId: o.conversationId }] : []),
          ...(o.guestId ? [{ guestId: o.guestId }] : []),
          ...(o.roomNumber ? [{ roomNumber: o.roomNumber }] : []),
        ],
      },
      select: { id: true, requestText: true },
    })
    const same = recent.find((r) => fold(r.requestText) === fold(o.text))
    if (same) {
      app.log.info({ orderId: same.id }, 'Aynı talep az önce açılmış; ikincisi açılmadı')
      return { id: same.id, text: o.text, departmentId: department?.id ?? null, departmentName: department?.name ?? null, duplicate: true }
    }
  }

  const order = await app.prisma.order.create({
    data: {
      hotelId: o.hotelId,
      departmentId: department?.id ?? null,
      departmentKey: department?.key ?? 'OTHER',
      guestId: o.guestId ?? null,
      conversationId: o.conversationId ?? null,
      category: o.category ?? (o.isComplaint && !o.isRequest ? 'COMPLAINT' : (department?.key ?? 'OTHER')),
      urgency: o.urgency,
      requestText: o.text,
      roomNumber: o.roomNumber,
      note: o.note ?? null,
      status: 'OPEN',
      source: o.source,
      isRequest: o.isRequest,
      isComplaint: o.isComplaint,
    },
    select: { id: true },
  })
  app.log.info({ orderId: order.id, department: department?.key ?? 'OTHER', source: o.source }, 'Talep açıldı')

  if (o.isRequest) {
    publish(o.hotelId, { type: 'order', id: order.id, reason: 'created', departmentId: department?.id ?? null })
    // Bildirim beklenmez: misafire cevap gecikmesin, bildirim hatası talebi bozmasın
    void notifyNewOrder(app, order.id, o.image ?? null).catch((err) =>
      app.log.error({ err, orderId: order.id }, 'Personel bildirimi gönderilemedi'),
    )
  }
  return { id: order.id, text: o.text, departmentId: department?.id ?? null, departmentName: department?.name ?? null, duplicate: false }
}

/** Durum değişikliği: SLA damgaları, üstlenen kişi ve canlı güncelleme birlikte işlenir. */
export async function setOrderStatus(
  app: FastifyInstance,
  order: { id: string; hotelId: string; departmentId: string | null; acknowledgedAt: Date | null; resolvedAt: Date | null; handledById: string | null },
  status: OrderStatusValue,
  userId: string | null,
): Promise<void> {
  await app.prisma.order.update({
    where: { id: order.id },
    data: {
      status,
      ...slaTimestampsFor(status, order),
      ...(status === 'OPEN' ? { handledById: null } : !order.handledById && userId ? { handledById: userId } : {}),
    },
  })
  publish(order.hotelId, { type: 'order', id: order.id, reason: 'updated', departmentId: order.departmentId })
}

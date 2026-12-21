import { FastifyInstance } from 'fastify'
import { publish } from '../realtime/events'
import { notifyEscalation } from './notify-staff'

// ─────────────────────────────────────────────────
// SLA TAKİBİ
// Otelin süresini (varsayılan 15 dk) aşmış ve kimsenin dokunmadığı talepler
// yöneticilere, vardiyadaki personele ve panele bildirilir. Her talep bir kez.
// ─────────────────────────────────────────────────

export async function checkSlaBreaches(app: FastifyInstance): Promise<void> {
  const hotels = await app.prisma.hotel.findMany({ where: { isActive: true }, select: { id: true, slaMinutes: true } })
  for (const hotel of hotels) {
    const minutes = hotel.slaMinutes > 0 ? hotel.slaMinutes : 15
    const overdue = await app.prisma.order.findMany({
      where: {
        hotelId: hotel.id, deletedAt: null, isRequest: true, status: 'OPEN', escalatedAt: null,
        createdAt: { lte: new Date(Date.now() - minutes * 60_000), gte: new Date(Date.now() - 24 * 3600_000) },
      },
      select: { id: true, createdAt: true, departmentId: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    })
    for (const order of overdue) {
      // Önce damga: bildirim yarıda kalsa bile aynı talep her 5 dakikada bir tekrar bildirilmesin
      const { count } = await app.prisma.order.updateMany({ where: { id: order.id, escalatedAt: null }, data: { escalatedAt: new Date() } })
      if (!count) continue
      publish(hotel.id, { type: 'order', id: order.id, reason: 'escalated', departmentId: order.departmentId })
      await notifyEscalation(app, order.id, Math.round((Date.now() - order.createdAt.getTime()) / 60_000)).catch((err) =>
        app.log.error({ err, orderId: order.id }, 'Gecikme bildirimi gönderilemedi'),
      )
    }
    if (overdue.length) app.log.warn({ hotelId: hotel.id, count: overdue.length, minutes }, 'Süresi geçen talepler bildirildi')
  }
}

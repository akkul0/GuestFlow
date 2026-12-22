import { FastifyInstance } from 'fastify'
import { requireRole } from '../../common/guards/auth.guard'
import { audit } from '../../common/guards/tenant'
import { createError } from '../../common/utils/errors'
import { normalizePhone, waIdFromPhone } from '../../common/utils/phone'
import { erasePerson } from './erase'

// ─────────────────────────────────────────────────────────────
// KİŞİSEL VERİ BAŞVURULARI (KVKK m.11, GDPR m.15 ve 17)
//
// Misafir otele "bende ne var, silin" dediğinde otel yöneticisi telefon
// numarasıyla arar, dökümünü verir ya da kalıcı siler. Her işlem denetim
// kaydına yazılır; numaranın yalnızca son dört hanesi kaydedilir.
// ─────────────────────────────────────────────────────────────
export async function privacyRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireRole('SUPER_ADMIN', 'HOTEL_ADMIN'))

  const route = (summary: string) => ({
    config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    schema: {
      tags: ['Privacy'],
      summary,
      body: { type: 'object', required: ['phone'], properties: { phone: { type: 'string', minLength: 7, maxLength: 30 } } },
    },
  })

  const find = async (hotelId: string, raw: string) => {
    const phone = normalizePhone(raw)
    if (phone.replace(/\D/g, '').length < 8) throw createError(400, 'Geçerli bir telefon numarası girin')
    const guests = await app.prisma.guest.findMany({
      where: { hotelId, phone },
      include: { room: { select: { number: true } }, companions: { select: { firstName: true, lastName: true, phone: true, birthDate: true } } },
    })
    const guestIds = guests.map((g) => g.id)
    const conversations = await app.prisma.conversation.findMany({
      where: { hotelId, OR: [{ guestId: { in: guestIds } }, { waContactId: waIdFromPhone(phone) }] },
      select: { id: true, displayName: true, waContactId: true, language: true, createdAt: true, _count: { select: { messages: true } } },
    })
    const companions = await app.prisma.guestCompanion.findMany({
      where: { phone, guest: { hotelId } },
      select: { firstName: true, lastName: true, phone: true, birthDate: true },
    })
    const orderWhere = { hotelId, OR: [{ guestId: { in: guestIds } }, { conversationId: { in: conversations.map((c) => c.id) } }] }
    return { phone, guests, guestIds, conversations, companions, orderWhere }
  }

  const trace = (request: any, action: string, phone: string, more: object = {}) =>
    audit(app, request, { hotelId: request.user.hotelId, action, entity: 'PrivacyRequest', newValue: { phoneEnding: phone.slice(-4), ...more } })

  // Ne kadar veri var? (silmeden önce gösterilir)
  app.post<{ Body: { phone: string } }>('/lookup', { ...route('What is stored for a phone number'), handler: async (request, reply) => {
    const p = await find(request.user.hotelId, request.body.phone)
    return reply.send({
      phone: p.phone,
      names: [...new Set([...p.guests, ...p.companions].map((g) => `${g.firstName} ${g.lastName ?? ''}`.trim()).concat(p.conversations.map((c) => c.displayName ?? '')))].filter(Boolean),
      guests: p.guests.length + p.companions.length,
      conversations: p.conversations.length,
      messages: p.conversations.reduce((n, c) => n + c._count.messages, 0),
      orders: await app.prisma.order.count({ where: p.orderWhere }),
    })
  } })

  // Kişiye verilecek döküm
  app.post<{ Body: { phone: string } }>('/export', { ...route('Export everything stored for a phone number'), handler: async (request, reply) => {
    const p = await find(request.user.hotelId, request.body.phone)
    const [messages, orders] = await Promise.all([
      app.prisma.message.findMany({
        where: { conversationId: { in: p.conversations.map((c) => c.id) } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, direction: true, contentType: true, body: true, bodyOriginal: true, mediaMimeType: true, isAiGenerated: true },
      }),
      app.prisma.order.findMany({
        where: p.orderWhere,
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, category: true, requestText: true, roomNumber: true, status: true, isComplaint: true, note: true },
      }),
    ])
    await trace(request, 'PRIVACY_EXPORT', p.phone, { messages: messages.length })
    return reply.header('Cache-Control', 'no-store').send({
      generatedAt: new Date().toISOString(),
      phone: p.phone,
      guests: p.guests.map(({ id: _id, hotelId: _h, roomId: _r, room, ...g }) => ({ ...g, room: room?.number ?? null })),
      companions: p.companions,
      conversations: p.conversations.map(({ id: _id, _count, ...c }) => c),
      messages,
      orders,
    })
  } })

  app.post<{ Body: { phone: string } }>('/erase', { ...route('Permanently erase everything stored for a phone number'), handler: async (request, reply) => {
    const hotelId = request.user.hotelId
    const p = await find(hotelId, request.body.phone)
    const result = await erasePerson(app, hotelId, { guestIds: p.guestIds, phones: [p.phone] })
    await trace(request, 'PRIVACY_ERASE', p.phone, result)
    return reply.send(result)
  } })
}

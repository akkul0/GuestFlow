import { FastifyInstance } from 'fastify'
import { phoneFromWaId, waIdFromPhone } from '../../common/utils/phone'

/** WhatsApp numarasından misafiri (ya da aynı odadaki refakatçiyi) bulur. */
export async function findGuestByWaId(app: FastifyInstance, hotelId: string, waId: string) {
  const e164 = phoneFromWaId(waId)
  const guest = await app.prisma.guest.findFirst({ where: { hotelId, isActive: true, phone: { in: [e164, waId] } } })
  if (guest) return { guest, companionName: null as string | null }
  const companion = await app.prisma.guestCompanion.findFirst({
    where: { phone: e164, guest: { hotelId, isActive: true } },
    include: { guest: true },
  })
  return companion
    ? { guest: companion.guest, companionName: [companion.firstName, companion.lastName].filter(Boolean).join(' ') }
    : null
}

/**
 * Odada ŞU AN kalan misafir. Eskiden odaya atanmış herhangi bir aktif kayıt
 * alınıyordu: çıkışı aylar önce olmuş misafirin adına talep açılabiliyordu.
 */
export async function findGuestInRoom(app: FastifyInstance, hotelId: string, roomNumber: string) {
  const now = Date.now()
  const day = 24 * 3600_000
  return app.prisma.guest.findFirst({
    where: {
      hotelId, isActive: true, room: { number: roomNumber },
      AND: [
        { OR: [{ checkOutDate: null }, { checkOutDate: { gte: new Date(now - day) } }] },
        { OR: [{ checkInDate: null }, { checkInDate: { lte: new Date(now + day) } }] },
      ],
    },
    orderBy: [{ checkInDate: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
  })
}

/** Misafir daha önce yazdıysa, bağlanmamış sohbetini kaydına bağlar. */
export async function linkConversations(app: FastifyInstance, hotelId: string, guest: { id: string; firstName: string; lastName: string; phone: string | null }) {
  if (!guest.phone) return
  await app.prisma.conversation.updateMany({
    where: { hotelId, waContactId: waIdFromPhone(guest.phone), guestId: null },
    data: { guestId: guest.id, displayName: `${guest.firstName} ${guest.lastName}`.trim() },
  })
}

const fold = (s: string) =>
  s.toLocaleLowerCase('tr').normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i').replace(/[^\p{L}\s]/gu, ' ').trim()

/** Soyadı, yazanın WhatsApp adında ya da mesajında geçiyor mu? */
export function mentionsSurname(lastName: string, ...texts: (string | null | undefined)[]): boolean {
  const surname = fold(lastName)
  if (surname.length < 3) return false
  return texts.some((t) => t && fold(t).split(/\s+/).includes(surname))
}

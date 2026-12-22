import { FastifyInstance } from 'fastify'
import { waIdFromPhone } from '../../common/utils/phone'

export const ERASED_TEXT = '[Kişisel veri silindi]'

export interface EraseResult {
  guests: number
  conversations: number
  messages: number
  orders: number
}

/**
 * Bir kişiye ait her şeyi kalıcı olarak siler: misafir kartı, refakatçi kaydı,
 * sohbetler (mesaj, fotoğraf, ses) ve Meta'dan gelen ham bildirimler.
 *
 * Talepler silinmez, kişiden koparılır: açık olanın metni iş bitene kadar kalır
 * (klima hâlâ bozuktur), kapananların metni, notu ve oda numarası da gider.
 * Böylece departman sayıları ve süre raporları bozulmaz.
 */
export async function erasePerson(
  app: FastifyInstance,
  hotelId: string,
  who: { guestIds: string[]; phones: string[] },
): Promise<EraseResult> {
  const waIds = [...new Set(who.phones.map(waIdFromPhone).filter((w) => w.length >= 7))]
  return app.prisma.$transaction(
    async (tx) => {
      const conversationIds = (
        await tx.conversation.findMany({
          where: { hotelId, OR: [{ guestId: { in: who.guestIds } }, { waContactId: { in: waIds } }] },
          select: { id: true },
        })
      ).map((c) => c.id)

      const theirs = { hotelId, OR: [{ guestId: { in: who.guestIds } }, { conversationId: { in: conversationIds } }] }
      const orders = (await tx.order.findMany({ where: theirs, select: { id: true } })).map((o) => o.id)
      await tx.order.updateMany({
        where: { id: { in: orders }, OR: [{ status: { in: ['DONE', 'CANCELLED'] } }, { deletedAt: { not: null } }, { isRequest: false }] },
        data: { requestText: ERASED_TEXT, note: null, roomNumber: null },
      })
      await tx.order.updateMany({ where: { id: { in: orders } }, data: { guestId: null, conversationId: null } })

      const messages = await tx.message.count({ where: { conversationId: { in: conversationIds } } })
      const conversations = await tx.conversation.deleteMany({ where: { id: { in: conversationIds } } })
      if (who.phones.length) {
        await tx.guestCompanion.deleteMany({ where: { phone: { in: who.phones }, guest: { hotelId } } })
      }
      const guests = await tx.guest.deleteMany({ where: { id: { in: who.guestIds }, hotelId } })

      if (waIds.length) {
        const patterns = waIds.map((w) => `%"${w}"%`)
        await tx.$executeRaw`DELETE FROM "webhook_events" WHERE "status" <> 'RECEIVED' AND "payload"::text LIKE ANY(${patterns}::text[])`
      }
      return { guests: guests.count, conversations: conversations.count, messages, orders: orders.length }
    },
    { timeout: 60_000 },
  )
}

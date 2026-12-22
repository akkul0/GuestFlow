import { FastifyInstance } from 'fastify'
import { erasePerson } from './erase'

// ─────────────────────────────────────────────────────────────
// SAKLAMA SÜRELERİ
//
// Süresi dolan kişisel veri her gece (ve sunucu açılışında) kalıcı silinir.
// Bu süreler stayline.net/privacy sayfasında yazılıdır: burada değişirse orada
// da değişmeli.
//
//   RETENTION_MONTHS (12)   mesajlar, medya, misafir kartları (çıkıştan sonra),
//                           demo randevuları
//   her zaman 24 ay         talep kayıtları, denetim kaydı
//   her zaman 30 gün        personelin sildiği sohbetler
// ─────────────────────────────────────────────────────────────
const DAY = 24 * 3600_000
const TRASH_DAYS = 30
const RECORD_MONTHS = 24

function monthsAgo(n: number, now: Date): Date {
  const d = new Date(now)
  d.setMonth(d.getMonth() - n)
  return d
}

export function retentionMonths(): number {
  const n = parseInt(process.env.RETENTION_MONTHS ?? '12')
  // Yanlış yazılmış bir ayar (0, boş, harf) bütün veriyi silmesin
  return Number.isFinite(n) && n >= 1 ? n : 12
}

export async function runRetention(app: FastifyInstance, now = new Date()) {
  const cutoff = monthsAgo(retentionMonths(), now)
  const recordCutoff = monthsAgo(RECORD_MONTHS, now)
  const db = app.prisma

  const trash = await db.conversation.deleteMany({ where: { deletedAt: { lt: new Date(now.getTime() - TRASH_DAYS * DAY) } } })
  const messages = await db.message.deleteMany({ where: { createdAt: { lt: cutoff } } })
  const conversations = await db.conversation.deleteMany({
    where: { createdAt: { lt: cutoff }, OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: cutoff } }] },
  })

  // Çıkışı geçmiş misafirler. Çıkış tarihi yoksa kaydın son değiştiği an esas alınır.
  let guests = 0
  for (;;) {
    const batch = await db.guest.findMany({
      where: { OR: [{ checkOutDate: { lt: cutoff } }, { checkOutDate: null, updatedAt: { lt: cutoff } }] },
      select: { id: true, hotelId: true },
      take: 200,
    })
    // Hâlâ yazışan birinin sohbeti kalır (eskileri yukarıda silindi); yalnızca karttan ayrılır
    await db.conversation.updateMany({ where: { guestId: { in: batch.map((g) => g.id) } }, data: { guestId: null } })
    for (const g of batch) guests += (await erasePerson(app, g.hotelId, { guestIds: [g.id], phones: [] })).guests
    if (batch.length < 200) break
  }

  const orders = await db.order.deleteMany({ where: { createdAt: { lt: recordCutoff } } })
  const demos = await db.demoBooking.deleteMany({ where: { slotStart: { lt: cutoff } } })
  const audits = await db.auditLog.deleteMany({ where: { createdAt: { lt: recordCutoff } } })
  const tokens = await db.refreshToken.deleteMany({ where: { expiresAt: { lt: now } } })

  const counts = {
    trash: trash.count, messages: messages.count, conversations: conversations.count, guests,
    orders: orders.count, demos: demos.count, audits: audits.count, tokens: tokens.count,
  }
  app.log.info(counts, 'Saklama süresi dolan veriler silindi')
  return counts
}

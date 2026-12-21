import { FastifyInstance } from 'fastify'
import { Prisma } from '@prisma/client'
import { AiService } from '../ai/ai.service'
import { directionsText, geoOf, nearbyText, weatherText } from '../ai/places'
import { NO_FACTS, ReplyFacts } from '../ai/prompt'
import type { UnderstoodRequest } from '../ai/understand'
import { knowledgeForAi } from '../knowledge/knowledge.service'
import { createOrder } from '../orders/order.service'
import { findGuestByWaId, findGuestInRoom, mentionsSurname } from '../guests/guest-match'
import { publish } from '../realtime/events'
import { downloadMedia, sendText } from '../whatsapp/graph'
import { phoneFromWaId, waIdFromPhone } from '../../common/utils/phone'

// ─────────────────────────────────────────────────────────────
// GELEN MESAJ HATTI
//
//   1. receive()  Mesaj ANINDA kaydedilir ve panele düşer.
//   2. Kısa bekleme: misafir art arda yazıyorsa hepsi birlikte ele alınır
//      (üç mesaja üç ayrı cevap gitmez). Aynı sohbet asla paralel işlenmez.
//   3. handle()   Anla → talepleri aç → SONRA cevap yaz.
//      Eskiden sıra tersti: asistan "ilettim" diyor, talep sonra (bazen hiç)
//      açılıyordu. Artık cevap, gerçekten ne kaydedildiğini bilerek yazılır.
//
// Sunucu işlem sırasında kapanırsa ele alınmamış mesajlar (aiHandledAt boş)
// sweep() ile yeniden işlenir.
// ─────────────────────────────────────────────────────────────

export interface InboundMessage {
  waContactId: string
  waMessageId: string
  body: string
  contentType: 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'AUDIO' | 'VIDEO' | 'LOCATION' | 'STICKER' | 'INTERACTIVE'
  mediaUrl?: string
  displayName?: string
}

interface PendingRequest extends UnderstoodRequest {
  messageId?: string
}

const STATUS_TR: Record<string, string> = { OPEN: 'sırada', ACKNOWLEDGED: 'ekip üstlendi', IN_PROGRESS: 'hazırlanıyor' }
const ROOM_WAIT_MS = 10 * 60_000
const HISTORY = 12

const chatInclude = {
  hotel: true,
  guest: { include: { room: { select: { number: true } } } },
} satisfies Prisma.ConversationInclude
type Chat = Prisma.ConversationGetPayload<{ include: typeof chatInclude }>

export class InboundPipeline {
  private timers = new Map<string, NodeJS.Timeout>()
  private running = new Map<string, Promise<void>>()
  private debounceMs = parseInt(process.env.AI_DEBOUNCE_MS ?? '', 10) || 1500

  constructor(private app: FastifyInstance, private ai: AiService) {}

  // ── 1. Kaydet ──────────────────────────────────────────────
  async receive(hotelId: string, m: InboundMessage): Promise<{ conversationId: string; messageId: string }> {
    const chat = await this.openChat(hotelId, m)

    let media: { buffer: Buffer; mimeType: string } | null = null
    if (m.mediaUrl) media = await downloadMedia(m.mediaUrl, chat.hotel.waAccessToken)

    const now = new Date()
    const message = await this.app.prisma.message.create({
      data: {
        conversationId: chat.id, hotelId, waMessageId: m.waMessageId,
        direction: 'INBOUND', contentType: m.contentType, body: m.body || null,
        mediaUrl: m.mediaUrl, mediaData: media?.buffer.toString('base64') ?? null, mediaMimeType: media?.mimeType ?? null,
        status: 'DELIVERED', deliveredAt: now,
        // Çıkartma cevap gerektirmez
        aiHandledAt: m.contentType === 'STICKER' ? now : null,
      },
      select: { id: true },
    })
    await this.app.prisma.conversation.update({
      where: { id: chat.id },
      data: { lastMessageAt: now, unreadCount: { increment: 1 }, status: 'OPEN', deletedAt: null },
    })
    publish(hotelId, { type: 'conversation', id: chat.id, reason: 'inbound' })

    if (media && (m.contentType === 'AUDIO' || m.contentType === 'VIDEO')) {
      const spoken = await this.ai.transcribe(media.buffer, media.mimeType)
      if (spoken) {
        await this.app.prisma.message.update({
          where: { id: message.id },
          data: { body: [m.body, spoken].filter(Boolean).join('\n') },
        })
        publish(hotelId, { type: 'conversation', id: chat.id, reason: 'updated' })
      }
    }

    if (m.contentType !== 'STICKER') this.schedule(chat.id)
    return { conversationId: chat.id, messageId: message.id }
  }

  private async openChat(hotelId: string, m: InboundMessage): Promise<Chat> {
    const where = { hotelId_waContactId: { hotelId, waContactId: m.waContactId } }
    const existing = await this.app.prisma.conversation.findUnique({ where, include: chatInclude })
    // Bağlı misafir yoksa ya da çıkış yapmışsa numaradan yeniden aranır:
    // sohbet, misafir kaydından (PMS) önce başlamış olabilir.
    if (existing?.guest?.isActive) return existing
    const match = await findGuestByWaId(this.app, hotelId, m.waContactId)
    const name = match ? (match.companionName ?? `${match.guest.firstName} ${match.guest.lastName}`.trim()) : null

    if (existing) {
      if (!match || match.guest.id === existing.guestId) return existing
      return this.app.prisma.conversation.update({ where, data: { guestId: match.guest.id, displayName: name! }, include: chatInclude })
    }
    return this.app.prisma.conversation.upsert({
      where,
      update: {},
      create: {
        hotelId, waContactId: m.waContactId, guestId: match?.guest.id ?? null,
        displayName: name ?? m.displayName ?? phoneFromWaId(m.waContactId),
        language: match?.guest.language ?? 'tr', lastMessageAt: new Date(),
      },
      include: chatInclude,
    })
  }

  // ── 2. Sıraya al ───────────────────────────────────────────
  schedule(conversationId: string, delay = this.debounceMs): void {
    clearTimeout(this.timers.get(conversationId))
    this.timers.set(conversationId, setTimeout(() => {
      this.timers.delete(conversationId)
      void this.run(conversationId)
    }, delay))
  }

  /** Aynı sohbet için işler sıraya girer. */
  run(conversationId: string): Promise<void> {
    const previous = this.running.get(conversationId) ?? Promise.resolve()
    const next = previous
      .then(() => this.handle(conversationId))
      .catch((err) => this.app.log.error({ err, conversationId }, 'Gelen mesaj işlenemedi; tekrar denenecek'))
      .finally(() => {
        if (this.running.get(conversationId) === next) this.running.delete(conversationId)
      })
    this.running.set(conversationId, next)
    return next
  }

  /** Bekleyen ve süren bütün işlerin bitmesini bekler (kapanış ve testler). */
  async drain(): Promise<void> {
    for (const [id, timer] of [...this.timers]) {
      clearTimeout(timer)
      this.timers.delete(id)
      void this.run(id)
    }
    while (this.running.size) await Promise.all(this.running.values())
  }

  // ── 3. Ele al ──────────────────────────────────────────────
  private async handle(conversationId: string): Promise<void> {
    const { prisma } = this.app
    const chat = await prisma.conversation.findUnique({ where: { id: conversationId }, include: chatInclude })
    if (!chat || !chat.hotel.isActive) return
    const fresh = await prisma.message.findMany({
      where: { conversationId, direction: 'INBOUND', aiHandledAt: null, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      take: 10,
      omit: { mediaData: false },
    })
    if (!fresh.length) return
    const freshIds = fresh.map((m) => m.id)

    const older = (
      await prisma.message.findMany({
        where: { conversationId, id: { notIn: freshIds }, deletedAt: null, body: { not: null }, status: { not: 'FAILED' } },
        orderBy: { createdAt: 'desc' },
        take: HISTORY,
        select: { direction: true, body: true, bodyOriginal: true },
      })
    ).reverse()
    const history = older.map((m) => ({
      from: m.direction === 'INBOUND' ? ('guest' as const) : ('hotel' as const),
      // Misafirin kendi dilindeki hali (panelde görünen body Türkçe çeviridir)
      text: (m.direction === 'INBOUND' ? (m.bodyOriginal ?? m.body) : m.body) ?? '',
    }))

    const departments = await prisma.department.findMany({
      where: { hotelId: chat.hotelId, isActive: true },
      select: { key: true, name: true, keywords: true },
    })
    const openOrders = await prisma.order.findMany({
      where: {
        hotelId: chat.hotelId, deletedAt: null, isRequest: true,
        status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
        createdAt: { gte: new Date(Date.now() - 48 * 3600_000) },
        OR: [{ conversationId }, ...(chat.guestId ? [{ guestId: chat.guestId }] : [])],
      },
      orderBy: { createdAt: 'desc' }, take: 5,
      select: { requestText: true, status: true, createdAt: true },
    })
    const images = fresh
      .filter((m) => m.mediaData && /^image\/(jpeg|png|webp|gif)$/.test(m.mediaMimeType ?? ''))
      .slice(-2)
      .map((m) => ({ data: m.mediaData!, mimeType: m.mediaMimeType! }))
    const texts = fresh.map((m) => m.body ?? '')

    const aiOn = chat.isAiEnabled && chat.hotel.aiEnabled
    if (aiOn) publish(chat.hotelId, { type: 'typing', id: chat.id, on: true })
    try {
      const pending = (Array.isArray(chat.pendingRequests) ? chat.pendingRequests : []) as unknown as PendingRequest[]
      const u = await this.ai.understand({
        newMessages: texts, history, currentLanguage: chat.language,
        knownRoom: chat.guest?.room?.number ?? null,
        openRequests: [...openOrders.map((o) => o.requestText), ...pending.map((p) => p.text)],
        departments, images,
      })

      // Personel Türkçesini görür, misafirin kendi yazdığı ayrıca saklanır
      if (u.language !== 'tr') {
        await Promise.all(
          fresh.map((m, i) =>
            m.body && u.turkish[i] && u.turkish[i] !== m.body
              ? prisma.message.update({ where: { id: m.id }, data: { body: u.turkish[i], bodyOriginal: m.body, translatedFrom: u.language } })
              : null,
          ),
        )
      }

      const { facts, room, guest } = await this.recordRequests(chat, u, pending, freshIds, images, fresh.map((m) => m.body ?? ''))
      facts.open = openOrders.map((o) => ({
        text: o.requestText, status: STATUS_TR[o.status] ?? 'sırada',
        minutes: Math.max(1, Math.round((Date.now() - o.createdAt.getTime()) / 60_000)),
      }))

      await prisma.conversation.update({ where: { id: chat.id }, data: { language: u.language } })

      if (aiOn) {
        const geo = geoOf(chat.hotel)
        const [near, weather, knowledge] = await Promise.all([
          u.place ? nearbyText(u.place, geo, this.app.log) : '',
          weatherText(geo),
          knowledgeForAi(this.app, chat.hotelId).catch(() => ''),
        ])
        facts.extra.push(...[near, u.placeName ? directionsText(u.placeName, geo) : '', weather].filter(Boolean))

        const isCompanion = !!guest?.phone && waIdFromPhone(guest.phone) !== chat.waContactId
        const text = await this.ai.reply(
          chat.hotel,
          {
            hotel: chat.hotel, language: u.language, knowledge, facts,
            person: {
              name: guest ? (isCompanion ? chat.displayName : `${guest.firstName} ${guest.lastName}`.trim()) : null,
              room, checkIn: guest?.checkInDate ?? null, checkOut: guest?.checkOutDate ?? null,
              isVip: guest?.isVip ?? false, companionOf: isCompanion,
            },
          },
          [...history, { from: 'guest', text: texts.filter(Boolean).join('\n') || '(fotoğraf gönderdi)' }],
          images,
        )
        // Cevap yazılırken personel sohbeti devralmış olabilir
        const still = await prisma.conversation.findUnique({ where: { id: chat.id }, select: { isAiEnabled: true } })
        if (text && still?.isAiEnabled) await this.sendReply(chat, text)
      }
      await prisma.message.updateMany({ where: { id: { in: freshIds } }, data: { aiHandledAt: new Date() } })
    } catch (err) {
      this.ai.reportFailure(chat.hotelId, err)
      throw err
    } finally {
      if (aiOn) publish(chat.hotelId, { type: 'typing', id: chat.id, on: false })
      publish(chat.hotelId, { type: 'conversation', id: chat.id, reason: 'updated' })
    }
  }

  /** Talepleri açar; cevabın dayanacağı kesin durumu döndürür. */
  private async recordRequests(
    chat: Chat,
    u: Awaited<ReturnType<AiService['understand']>>,
    pending: PendingRequest[],
    messageIds: string[],
    images: { data: string; mimeType: string }[],
    guestTexts: string[],
  ) {
    const { prisma } = this.app
    const facts: ReplyFacts = { ...NO_FACTS, created: [], waitingForRoom: [], open: [], extra: [] }
    let guest = chat.guest
    let room = guest?.room?.number ?? null

    if (u.roomNumber && !room) {
      const [known, total] = await Promise.all([
        prisma.room.findFirst({ where: { hotelId: chat.hotelId, number: { equals: u.roomNumber, mode: 'insensitive' } }, select: { number: true } }),
        prisma.room.count({ where: { hotelId: chat.hotelId } }),
      ])
      if (known) room = known.number
      // Oda listesi girilmemiş otelde (ya da birkaç oda varken) numara denetlenemez
      else if (total < 20) room = u.roomNumber
      else facts.unknownRoom = u.roomNumber
    }

    // PMS'ten telefonsuz gelen misafir: oda + soyadı tutuyorsa sohbete bağla.
    // Yalnızca oda numarası yetmez; odasını yazan herkese misafirin adı ve
    // tarihleri gösterilmiş olurdu.
    if (room && !guest) {
      const inRoom = await findGuestInRoom(this.app, chat.hotelId, room)
      if (inRoom && mentionsSurname(inRoom.lastName, chat.displayName, ...guestTexts)) {
        await prisma.conversation.update({
          where: { id: chat.id },
          data: { guestId: inRoom.id, displayName: `${inRoom.firstName} ${inRoom.lastName}`.trim() },
        })
        if (!inRoom.phone) {
          await prisma.guest.update({ where: { id: inRoom.id }, data: { phone: phoneFromWaId(chat.waContactId) } }).catch(() => {})
        }
        guest = { ...inRoom, room: { number: room } }
      }
    }

    const requests: PendingRequest[] = [...pending, ...u.requests]
    const base = { hotelId: chat.hotelId, guestId: guest?.id ?? null, conversationId: chat.id, source: 'WHATSAPP' as const }
    const image = images[0] ? { data: Buffer.from(images[0].data, 'base64'), mimeType: images[0].mimeType } : null

    // Yapay zekâ kapalıysa oda soracak kimse yok: talep odasız da olsa açılır
    const canAskRoom = chat.isAiEnabled && chat.hotel.aiEnabled
    const waitedEnough = !!chat.pendingSince && Date.now() - chat.pendingSince.getTime() > ROOM_WAIT_MS
    if (requests.length && !room && canAskRoom && !waitedEnough) {
      facts.waitingForRoom = requests.map((r) => r.text)
      await prisma.conversation.update({
        where: { id: chat.id },
        data: { pendingRequests: requests as unknown as Prisma.InputJsonValue, pendingSince: chat.pendingSince ?? new Date() },
      })
    } else if (requests.length) {
      for (const r of requests) {
        const o = await createOrder(this.app, {
          ...base, text: r.text, departmentKey: r.department, urgency: r.urgency, roomNumber: room,
          isRequest: true, isComplaint: r.complaint, image,
        })
        facts.created.push({ text: r.text, department: o.departmentName })
      }
      await prisma.conversation.update({ where: { id: chat.id }, data: { pendingRequests: Prisma.DbNull, pendingSince: null } })
      await prisma.message.updateMany({ where: { id: { in: messageIds } }, data: { consumedAt: new Date() } })
    }

    if (u.complaint) {
      await createOrder(this.app, {
        ...base, text: u.complaint, departmentKey: 'OTHER', urgency: 'MEDIUM', roomNumber: room, isRequest: false, isComplaint: true,
      })
      facts.complaintNoted = true
    }
    if (u.wantsHuman) {
      await createOrder(this.app, {
        ...base, text: 'Misafir bir görevliyle yazışmak istiyor', departmentKey: 'FRONT_DESK', urgency: 'HIGH', roomNumber: room, isRequest: true, isComplaint: false,
      })
      facts.humanCalled = true
    }
    return { facts, room, guest }
  }

  private async sendReply(chat: Chat, text: string): Promise<void> {
    const row = { conversationId: chat.id, hotelId: chat.hotelId, direction: 'OUTBOUND' as const, body: text, isAiGenerated: true, isAutoSent: true }
    try {
      const waMessageId = await sendText(chat.hotel, chat.waContactId, text)
      await this.app.prisma.message.create({ data: { ...row, status: 'SENT', waMessageId, sentAt: new Date() } })
    } catch (err) {
      // Cevap panelde "gönderilemedi" olarak görünür; eskiden hiç iz kalmıyordu
      this.app.log.error({ err, conversationId: chat.id }, 'Yapay zekâ cevabı gönderilemedi')
      await this.app.prisma.message.create({ data: { ...row, status: 'FAILED', errorMessage: (err as Error).message.slice(0, 300) } })
    }
    await this.app.prisma.conversation.update({ where: { id: chat.id }, data: { lastMessageAt: new Date() } })
  }

  // ── Bakım: yarıda kalanlar ─────────────────────────────────
  async sweep(): Promise<void> {
    const now = Date.now()
    const stuck = await this.app.prisma.message.findMany({
      where: {
        direction: 'INBOUND', aiHandledAt: null, deletedAt: null,
        createdAt: { lt: new Date(now - 90_000), gt: new Date(now - 20 * 60_000) },
      },
      distinct: ['conversationId'], select: { conversationId: true }, take: 50,
    })
    for (const s of stuck) if (!this.timers.has(s.conversationId) && !this.running.has(s.conversationId)) void this.run(s.conversationId)

    // 20 dakikadır ele alınamayanlar bırakılır: çok geç gelen otomatik cevap
    // yarardan çok kafa karıştırır. Mesaj panelde okunmamış olarak durur.
    await this.app.prisma.message.updateMany({
      where: { direction: 'INBOUND', aiHandledAt: null, createdAt: { lte: new Date(now - 20 * 60_000) } },
      data: { aiHandledAt: new Date() },
    })

    // Oda numarası gelmeyen talepler kaybolmasın: odasız açılır
    const waiting = await this.app.prisma.conversation.findMany({
      where: { pendingSince: { lt: new Date(now - ROOM_WAIT_MS) } },
      select: { id: true, hotelId: true, guestId: true, pendingRequests: true, waContactId: true },
      take: 50,
    })
    for (const c of waiting) {
      const { count } = await this.app.prisma.conversation.updateMany({
        where: { id: c.id, pendingSince: { not: null } },
        data: { pendingRequests: Prisma.DbNull, pendingSince: null },
      })
      if (!count) continue
      for (const r of (Array.isArray(c.pendingRequests) ? c.pendingRequests : []) as unknown as PendingRequest[]) {
        await createOrder(this.app, {
          hotelId: c.hotelId, conversationId: c.id, guestId: c.guestId, source: 'WHATSAPP', text: r.text, departmentKey: r.department,
          urgency: r.urgency, roomNumber: null, isRequest: true, isComplaint: r.complaint,
          note: `Misafir oda numarasını yazmadı. WhatsApp: ${phoneFromWaId(c.waContactId)}`,
        })
      }
    }
  }
}

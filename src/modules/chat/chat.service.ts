import { FastifyInstance } from 'fastify'
import { Prisma, ConversationStatus, MessageDirection, MessageStatus } from '@prisma/client'
import { waIdFromPhone } from '../../common/utils/phone'
import { createError } from '../../common/utils/errors'
import { WhatsAppService } from '../whatsapp/whatsapp.service'
import { AiService } from '../ai/ai.service'
import { NO_FACTS } from '../ai/prompt'
import { knowledgeForAi } from '../knowledge/knowledge.service'
import { downloadMedia } from '../whatsapp/graph'
import { publish } from '../realtime/events'
import { SendMessageBody, ListConversationsQuery } from './chat.schema'


export class ChatService {
  private waService: WhatsAppService
  private aiService: AiService

  constructor(private app: FastifyInstance) {
    this.waService = new WhatsAppService(app)
    this.aiService = new AiService(app)
  }

  async listConversations(hotelId: string, query: ListConversationsQuery) {
    const { status, search, assignedTo, cursor, unreadOnly } = query
    const limit = parseInt(String(query.limit ?? 30))

    const where: Record<string, unknown> = { hotelId, deletedAt: null }
    if (status) where.status = status
    if (assignedTo) where.assignedTo = assignedTo
    if (unreadOnly) where.unreadCount = { gt: 0 }
    if (search) {
      where.OR = [
        { displayName: { contains: search, mode: 'insensitive' } },
        { waContactId: { contains: search } },
        { guest: { firstName: { contains: search, mode: 'insensitive' } } },
        { guest: { lastName: { contains: search, mode: 'insensitive' } } },
        // Mesaj İÇERİĞİ araması: "havlu" yazınca o kelimenin geçtiği
        // konuşmalar da listelenir (silinmemiş mesajlarda).
        { messages: { some: { body: { contains: search, mode: 'insensitive' }, deletedAt: null } } },
      ]
    }
    if (cursor) {
      where.lastMessageAt = { lt: new Date(cursor) }
    }

    const conversations = await this.app.prisma.conversation.findMany({
      where,
      orderBy: { lastMessageAt: 'desc' },
      take: limit + 1,
      include: {
        guest: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            phone: true,
            nationality: true,
            agencyName: true,
            roomId: true,
            room: { select: { number: true } },
            checkInDate: true,
            checkOutDate: true,
          },
        },
        agent: { select: { id: true, firstName: true, lastName: true } },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            body: true,
            direction: true,
            status: true,
            contentType: true,
            createdAt: true,
          },
        },
      },
    })

    const hasMore = conversations.length > limit
    const baseItems = hasMore ? conversations.slice(0, limit) : conversations
    const nextCursor = hasMore ? baseItems[baseItems.length - 1].lastMessageAt?.toISOString() : null

    // Mesaj içeriğinde arama yapıldıysa, her konuşma için EŞLEŞEN mesajı bul
    // ve matchedMessage olarak ekle — panel bunu "…havlu…" şeklinde gösterir.
    let items: typeof baseItems | (typeof baseItems[number] & { matchedMessage?: string | null })[] =
      baseItems
    if (search && search.trim()) {
      const term = search.trim()
      items = await Promise.all(
        baseItems.map(async (conv) => {
          // Son mesaj zaten terimi içeriyorsa ekstra sorgu yapma
          const last = conv.messages?.[0]
          if (last?.body && last.body.toLowerCase().includes(term.toLowerCase())) {
            return { ...conv, matchedMessage: null }
          }
          const hit = await this.app.prisma.message.findFirst({
            where: {
              conversationId: conv.id,
              deletedAt: null,
              body: { contains: term, mode: 'insensitive' },
            },
            orderBy: { createdAt: 'desc' },
            select: { body: true },
          })
          return { ...conv, matchedMessage: hit?.body ?? null }
        }),
      )
    }

    return { items, hasMore, nextCursor }
  }

  async getConversation(hotelId: string, conversationId: string) {
    const conversation = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
      include: {
        guest: {
          include: {
            room: true,
            companions: true,
          },
        },
        agent: { select: { id: true, firstName: true, lastName: true } },
        tags: true,
      },
    })

    if (!conversation) throw createError(404, 'Conversation not found')
    return conversation
  }

  async getMessages(hotelId: string, conversationId: string, cursor?: string, limit = 50) {
    // Verify ownership
    const conv = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
    })
    if (!conv) throw createError(404, 'Conversation not found')

    const where: Record<string, unknown> = { conversationId }
    if (cursor) where.createdAt = { lt: new Date(cursor) }

    const messages = await this.app.prisma.message.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      include: {
        sentBy: { select: { id: true, firstName: true, lastName: true } },
      },
    })

    const hasMore = messages.length > limit
    const items = hasMore ? messages.slice(0, limit) : messages
    const nextCursor = hasMore ? items[items.length - 1].createdAt.toISOString() : null

    return { items: items.reverse(), hasMore, nextCursor }
  }

  /** Mesajın dosyası (foto/ses/video). Meta bağlantısı 5 dakikada öldüğü için veritabanındaki kopya esastır. */
  async getMessageMedia(hotelId: string, messageId: string): Promise<{ buffer: Buffer; contentType: string } | null> {
    const message = await this.app.prisma.message.findFirst({
      where: { id: messageId, hotelId },
      omit: { mediaData: false },
      include: { conversation: { select: { hotel: { select: { id: true, waAccessToken: true } } } } },
    })
    if (!message) return null
    if (message.mediaData) {
      return { buffer: Buffer.from(message.mediaData, 'base64'), contentType: message.mediaMimeType ?? 'application/octet-stream' }
    }
    if (!message.mediaUrl) return null
    const file = await downloadMedia(message.mediaUrl, message.conversation.hotel.waAccessToken)
    return file ? { buffer: file.buffer, contentType: file.mimeType } : null
  }

  async deleteConversation(hotelId: string, conversationId: string) {
    // Konuşma bu otele mi ait?
    const conv = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
    })
    if (!conv) throw createError(404, 'Konuşma bulunamadı')

    // SOFT DELETE: konuşmayı fiziksel silmiyoruz, "silindi" işaretliyoruz.
    // Böylece mesajlar veritabanında kalır ve raporlardaki (Dashboard, günlük
    // rapor, MGB) istatistikler bozulmaz. Konuşma sadece listede gizlenir.
    await this.app.prisma.conversation.update({
      where: { id: conversationId },
      data: { deletedAt: new Date() },
    })
    return { message: 'Konuşma silindi' }
  }

  async createConversation(hotelId: string, guestId: string) {
    // Misafiri bul
    const guest = await this.app.prisma.guest.findFirst({
      where: { id: guestId, hotelId },
      include: { room: true },
    })
    if (!guest) throw createError(404, 'Misafir bulunamadı')
    if (!guest.phone) throw createError(400, 'Misafirin telefon numarası yok')

    // Telefonu normalize et (WhatsApp contact id formatı: + olmadan)
    // "0555…" gibi eski kayıtlar da doğru wa_id'ye çevrilir (bkz. common/utils/phone.ts)
    const waContactId = waIdFromPhone(guest.phone)

    // Bu misafir/telefon için zaten konuşma var mı?
    const existing = await this.app.prisma.conversation.findFirst({
      where: { hotelId, waContactId },
    })
    if (existing) {
      // Konuşma silinmişse dirilt + misafir bağını güncelle (listede görünsün,
      // sağ panelde misafir/oda bilgisi çıksın).
      if (existing.deletedAt || existing.guestId !== guest.id) {
        return this.app.prisma.conversation.update({
          where: { id: existing.id },
          data: { deletedAt: null, guestId: guest.id },
        })
      }
      return existing
    }

    // Yeni boş konuşma oluştur
    const conversation = await this.app.prisma.conversation.create({
      data: {
        hotelId,
        guestId: guest.id,
        waContactId,
        displayName: `${guest.firstName} ${guest.lastName}`.trim(),
        language: guest.language ?? 'tr',
        status: 'OPEN',
        isAiEnabled: true,
        lastMessageAt: new Date(),
        unreadCount: 0,
      },
    })

    return conversation
  }

  async sendMessage(
    hotelId: string,
    conversationId: string,
    body: SendMessageBody,
    userId: string,
  ) {
    const conversation = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
      include: { hotel: true },
    })
    if (!conversation) throw createError(404, 'Conversation not found')

    // ── WHATSAPP 24 SAAT PENCERESİ ────────────────────────
    // WhatsApp kuralı: misafir son 24 saat içinde yazmadıysa ona SERBEST
    // metin gönderilemez; yalnızca Meta'da onaylanmış bir şablon gidebilir.
    // Meta bu mesajı API'de KABUL EDER (200 + wamid), sonra webhook ile
    // sessizce "failed" (kod 131047) işaretler — yani panel "gönderildi"
    // gösterir ama mesaj asla ulaşmaz. Bu yüzden peşinen kontrol edip
    // kullanıcıya net sebebi söylüyoruz.
    if (!body.templateName) {
      const lastInbound = await this.app.prisma.message.findFirst({
        where: { conversationId, direction: MessageDirection.INBOUND },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      const elapsed = lastInbound
        ? Date.now() - lastInbound.createdAt.getTime()
        : Number.POSITIVE_INFINITY
      if (elapsed > 24 * 60 * 60 * 1000) {
        throw createError(
          409,
          'WhatsApp 24 saat kuralı: Misafir son 24 saattir yazmadığı için serbest mesaj gönderilemiyor. WhatsApp bu mesajı iletmez. Misafire ulaşmak için Meta\'da onaylanmış bir şablon mesajı kullanmanız gerekir.',
        )
      }
    }

    // ── Giden mesaj cevirisi ──────────────────────────────
    // Calisan Turkce yazar. Misafirin dili Turkce degilse, mesaji misafirin
    // diline cevir. Orijinal Turkce'yi sakla (panelde calisan gorur),
    // cevrilmis hali misafire gider.
    let outBody = body.body                 // misafire gidecek metin
    let outOriginal: string | null = null   // calisanin yazdigi (Turkce)
    let outToLang: string | null = null

    const guestLang = conversation.language ?? 'tr'
    if (
      body.autoTranslate === true &&
      body.body &&
      body.body.trim().length > 0 &&
      (body.contentType ?? 'TEXT') === 'TEXT' &&
      !body.templateName &&
      guestLang && !guestLang.startsWith('tr')
    ) {
      const translated = await this.aiService.translateMessage(body.body, guestLang)
      if (translated && translated !== body.body) {
        outOriginal = body.body        // calisanin orijinal Turkce metni
        outBody = translated           // misafire gidecek ceviri
        outToLang = guestLang
      }
    }

    // Create pending message record
    const message = await this.app.prisma.message.create({
      data: {
        conversationId,
        hotelId,
        direction: MessageDirection.OUTBOUND,
        contentType: body.contentType ?? 'TEXT',
        body: outBody,
        bodyOriginal: outOriginal,
        translatedFrom: outToLang ? 'tr' : null,
        templateName: body.templateName,
        templateData: body.templateData as Prisma.InputJsonValue | undefined,
        status: MessageStatus.PENDING,
        sentById: userId,
        isAiGenerated: false,
      },
    })

    // Send via WhatsApp API (cevrilmis metni gonder)
    try {
      const waMessageId = await this.waService.sendMessage(conversation, {
        ...body,
        body: outBody,
      })

      await this.app.prisma.message.update({
        where: { id: message.id },
        data: { waMessageId, status: MessageStatus.SENT, sentAt: new Date() },
      })

      await this.app.prisma.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: new Date() },
      })

      publish(hotelId, { type: 'conversation', id: conversationId, reason: 'outbound' })
      return { ...message, waMessageId, status: MessageStatus.SENT }
    } catch (err: unknown) {
      const error = err as Error
      await this.app.prisma.message.update({
        where: { id: message.id },
        data: { status: MessageStatus.FAILED, errorMessage: error.message },
      })
      throw createError(502, `WhatsApp delivery failed: ${error.message}`)
    }
  }

  async updateConversation(
    hotelId: string,
    conversationId: string,
    updates: { status?: string; assignedTo?: string | null; isAiEnabled?: boolean },
  ) {
    const conversation = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
    })
    if (!conversation) throw createError(404, 'Conversation not found')
    // Sohbet yalnızca bu otelin etkin personeline atanabilir (başka otelin
    // kullanıcı kimliği de kabul ediliyordu). Boş değer atamayı kaldırır.
    if (updates.assignedTo) {
      const agent = await this.app.prisma.user.findFirst({ where: { id: updates.assignedTo, hotelId, isActive: true }, select: { id: true } })
      if (!agent) throw createError(404, 'Personel bulunamadı')
    }

    publish(hotelId, { type: 'conversation', id: conversationId, reason: 'updated' })
    return this.app.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        ...(updates.status && { status: updates.status as ConversationStatus }),
        ...(updates.assignedTo !== undefined && { assignedTo: updates.assignedTo || null }),
        ...(updates.isAiEnabled !== undefined && { isAiEnabled: updates.isAiEnabled }),
      },
    })
  }

  async markAsRead(hotelId: string, conversationId: string) {
    const conversation = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
    })
    if (!conversation) throw createError(404, 'Conversation not found')

    await this.app.prisma.conversation.update({
      where: { id: conversationId },
      data: { unreadCount: 0 },
    })
  }

  /** Personele taslak önerir; misafire hiçbir şey gitmez, talep açılmaz. */
  async getAiSuggestion(hotelId: string, conversationId: string) {
    const chat = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
      include: {
        hotel: true,
        guest: { include: { room: { select: { number: true } } } },
        messages: { where: { deletedAt: null, body: { not: null } }, orderBy: { createdAt: 'desc' }, take: 12 },
        orders: {
          where: { deletedAt: null, isRequest: true, status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] } },
          orderBy: { createdAt: 'desc' }, take: 5,
        },
      },
    })
    if (!chat) throw createError(404, 'Sohbet bulunamadı')
    const history = [...chat.messages].reverse().map((m) => ({
      from: m.direction === 'INBOUND' ? ('guest' as const) : ('hotel' as const),
      text: (m.direction === 'INBOUND' ? (m.bodyOriginal ?? m.body) : m.body) ?? '',
    }))
    // Son sözü otel söylediyse öneri, misafirin son mesajına göre yazılır
    while (history.length && history.at(-1)!.from === 'hotel') history.pop()
    if (!history.length) return { suggestion: null }

    const suggestion = await this.aiService.reply(
      chat.hotel,
      {
        hotel: chat.hotel,
        language: chat.language,
        knowledge: await knowledgeForAi(this.app, hotelId).catch(() => ''),
        person: {
          name: chat.guest ? `${chat.guest.firstName} ${chat.guest.lastName}`.trim() : null,
          room: chat.guest?.room?.number ?? null,
          checkIn: chat.guest?.checkInDate ?? null, checkOut: chat.guest?.checkOutDate ?? null,
          isVip: chat.guest?.isVip ?? false, companionOf: false,
        },
        facts: {
          ...NO_FACTS,
          open: chat.orders.map((o) => ({
            text: o.requestText, status: o.status === 'OPEN' ? 'sırada' : 'ekip ilgileniyor',
            minutes: Math.max(1, Math.round((Date.now() - o.createdAt.getTime()) / 60_000)),
          })),
          extra: ['Bu metin otel personeline taslak olarak gösterilecek; personel okuyup kendisi gönderecek.'],
        },
      },
      history,
    )
    return { suggestion }
  }

  // Metindeki yazım/dilbilgisi hatalarını AI ile düzeltir.
  async correctText(text: string): Promise<string> {
    return this.aiService.correctText(text)
  }

  // Taslağı daha kibar/profesyonel hale getirir (AI).
  async enrichText(text: string): Promise<string> {
    return this.aiService.enrichText(text)
  }

  // Konuşmanın eşleşmiş misafirinin notunu getirir.
  async getGuestNotes(hotelId: string, conversationId: string): Promise<string> {
    const conv = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
      include: { guest: { select: { notes: true } } },
    })
    if (!conv) throw createError(404, 'Konuşma bulunamadı')
    return conv.guest?.notes ?? ''
  }

  // Konuşmanın eşleşmiş misafirine not kaydeder.
  async saveGuestNotes(hotelId: string, conversationId: string, notes: string) {
    const conv = await this.app.prisma.conversation.findFirst({
      where: { id: conversationId, hotelId },
      select: { id: true, guestId: true },
    })
    if (!conv) throw createError(404, 'Konuşma bulunamadı')
    if (!conv.guestId) {
      throw createError(400, 'Bu konuşma bir misafire bağlı değil, not kaydedilemez')
    }
    await this.app.prisma.guest.update({
      where: { id: conv.guestId },
      data: { notes },
    })
    return { message: 'Not kaydedildi', notes }
  }

  async getUnmatchedConversations(hotelId: string) {
    const conversations = await this.app.prisma.conversation.findMany({
      where: { hotelId, guestId: null, deletedAt: null, status: { not: ConversationStatus.ARCHIVED } },
      orderBy: { lastMessageAt: 'desc' },
      include: {
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    })

    return { items: conversations, total: conversations.length }
  }

  async matchGuest(hotelId: string, conversationId: string, guestId: string) {
    const [conversation, guest] = await Promise.all([
      this.app.prisma.conversation.findFirst({ where: { id: conversationId, hotelId } }),
      this.app.prisma.guest.findFirst({ where: { id: guestId, hotelId } }),
    ])

    if (!conversation) throw createError(404, 'Conversation not found')
    if (!guest) throw createError(404, 'Guest not found')

    return this.app.prisma.conversation.update({
      where: { id: conversationId },
      data: { guestId, displayName: `${guest.firstName} ${guest.lastName}` },
      include: { guest: true },
    })
  }
}

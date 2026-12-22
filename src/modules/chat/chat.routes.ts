import { FastifyInstance } from 'fastify'
import { ChatService } from './chat.service'
import { listConversationsSchema, sendMessageSchema, updateConversationSchema } from './chat.schema'
import { authenticate, requireGuestComms } from '../../common/guards/auth.guard'

// Dosyayı misafir gönderir ve türünü de o belirler. HTML ya da SVG olarak
// panelin adresinden açılsaydı içindeki kod personelin oturumuyla çalışırdı;
// yalnızca zararsız türler tarayıcıda açılır, gerisi indirilir.
const INLINE_MEDIA = /^(image\/(jpeg|png|webp|gif)|video\/(mp4|3gpp|webm|quicktime)|audio\/[a-z0-9.+-]+|application\/pdf)$/
const MEDIA_EXT: Record<string, string> = {
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
}

export async function chatRoutes(app: FastifyInstance) {
  const chatService = new ChatService(app)

  // All chat routes require auth
  // Misafir iletişimi: yönetim rolleri + AGENT her zaman; departman şefi
  // (ORDER_TAKER) yalnızca departmanının guestAccess bayrağı açıksa.
  app.addHook('preHandler', requireGuestComms)

  // GET /chat/conversations
  app.get('/conversations', {
    schema: { tags: ['Chat'], summary: 'List conversations for current hotel' },
    handler: async (request, reply) => {
      const result = await chatService.listConversations(request.user.hotelId, listConversationsSchema.parse(request.query))
      return reply.send(result)
    },
  })

  // POST /chat/conversations — misafirle yeni konuşma başlat (varsa mevcut döner)
  app.post<{ Body: { guestId: string } }>('/conversations', {
    schema: { tags: ['Chat'], summary: 'Start a conversation with a guest' },
    handler: async (request, reply) => {
      const { guestId } = request.body
      if (!guestId) return reply.status(400).send({ message: 'guestId gerekli' })
      const conversation = await chatService.createConversation(request.user.hotelId, guestId)
      return reply.status(201).send(conversation)
    },
  })

  // GET /chat/conversations/:id
  app.get<{ Params: { id: string } }>('/conversations/:id', {
    schema: { tags: ['Chat'], summary: 'Get conversation with messages' },
    handler: async (request, reply) => {
      const result = await chatService.getConversation(request.user.hotelId, request.params.id)
      return reply.send(result)
    },
  })

  // GET /chat/conversations/:id/messages
  app.get<{ Params: { id: string }; Querystring: { cursor?: string; limit?: string } }>(
    '/conversations/:id/messages',
    {
      schema: { tags: ['Chat'], summary: 'Paginate messages in a conversation' },
      handler: async (request, reply) => {
        const limit = Math.min(200, Math.max(1, parseInt(request.query.limit ?? '50') || 50))
        const result = await chatService.getMessages(
          request.user.hotelId,
          request.params.id,
          request.query.cursor,
          limit,
        )
        return reply.send(result)
      },
    },
  )

  // POST /chat/conversations/:id/messages
  app.post<{ Params: { id: string }; Body: any }>(
    '/conversations/:id/messages',
    {
      schema: {
        tags: ['Chat'],
        summary: 'Send a message to a conversation',
        body: {
          type: 'object',
          properties: {
            body: { type: 'string' },
            contentType: { type: 'string' },
            templateName: { type: 'string' },
            // Şablon değişkenleri: { language: 'tr', variables: ['Ahmet'] }
            templateData: { type: 'object', additionalProperties: true },
            autoTranslate: { type: 'boolean' },
          },
        },
      },
      handler: async (request, reply) => {
        const result = await chatService.sendMessage(
          request.user.hotelId,
          request.params.id,
          sendMessageSchema.parse(request.body),
          request.user.sub,
        )
        return reply.status(201).send(result)
      },
    },
  )

  // PATCH /chat/conversations/:id
  app.patch<{ Params: { id: string }; Body: any }>(
    '/conversations/:id',
    {
      schema: {
        tags: ['Chat'],
        summary: 'Update conversation status or assignment',
        body: {
          type: 'object',
          properties: {
            status: { type: 'string' },
            assignedTo: { type: ['string', 'null'] },
            isAiEnabled: { type: 'boolean' },
          },
        },
      },
      handler: async (request, reply) => {
        const result = await chatService.updateConversation(
          request.user.hotelId,
          request.params.id,
          updateConversationSchema.parse(request.body),
        )
        return reply.send(result)
      },
    },
  )

  // DELETE /chat/conversations/:id — konuşmayı sil
  app.delete<{ Params: { id: string } }>('/conversations/:id', {
    schema: { tags: ['Chat'], summary: 'Delete a conversation' },
    handler: async (request, reply) => {
      const result = await chatService.deleteConversation(
        request.user.hotelId,
        request.params.id,
      )
      return reply.send(result)
    },
  })

  // POST /chat/conversations/:id/read
  app.post<{ Params: { id: string } }>('/conversations/:id/read', {
    schema: { tags: ['Chat'], summary: 'Mark conversation as read' },
    handler: async (request, reply) => {
      await chatService.markAsRead(request.user.hotelId, request.params.id)
      return reply.send({ message: 'Marked as read' })
    },
  })

  // POST /chat/conversations/:id/ai-suggest
  app.post<{ Params: { id: string } }>('/conversations/:id/ai-suggest', {
    schema: { tags: ['Chat'], summary: 'Get AI-generated reply suggestion' },
    handler: async (request, reply) => {
      const result = await chatService.getAiSuggestion(request.user.hotelId, request.params.id)
      return reply.send(result)
    },
  })

  // POST /chat/correct-text — metindeki yazım hatalarını AI ile düzelt
  app.post<{ Body: { text: string } }>('/correct-text', {
    schema: { tags: ['Chat'], summary: 'Correct spelling/grammar of a draft' },
    handler: async (request, reply) => {
      const text = request.body?.text ?? ''
      if (!text.trim()) return reply.send({ text: '' })
      const corrected = await chatService.correctText(text)
      return reply.send({ text: corrected })
    },
  })

  // POST /chat/enrich-text — taslağı AI ile kibarlaştır/zenginleştir
  app.post<{ Body: { text: string } }>('/enrich-text', {
    schema: { tags: ['Chat'], summary: 'Enrich a draft to be more polite/professional' },
    handler: async (request, reply) => {
      const text = request.body?.text ?? ''
      if (!text.trim()) return reply.send({ text: '' })
      const enriched = await chatService.enrichText(text)
      return reply.send({ text: enriched })
    },
  })

  // GET /chat/conversations/:id/notes — misafir notunu getir
  app.get<{ Params: { id: string } }>('/conversations/:id/notes', {
    schema: { tags: ['Chat'], summary: 'Get guest notes for a conversation' },
    handler: async (request, reply) => {
      const notes = await chatService.getGuestNotes(request.user.hotelId, request.params.id)
      return reply.send({ notes })
    },
  })

  // PUT /chat/conversations/:id/notes — misafir notunu kaydet
  app.put<{ Params: { id: string }; Body: { notes: string } }>('/conversations/:id/notes', {
    schema: { tags: ['Chat'], summary: 'Save guest notes for a conversation' },
    handler: async (request, reply) => {
      const result = await chatService.saveGuestNotes(
        request.user.hotelId,
        request.params.id,
        request.body?.notes ?? '',
      )
      return reply.send(result)
    },
  })

  // GET /chat/unmatched
  // GET /chat/messages/:id/media — mesaj medyasını (foto/video/ses/belge) döndürür.
  // Gelen medya, Meta'nın bağlantısı 5 dakikada geçersiz kaldığı için mesaj
  // gelir gelmez veritabanına kaydedilir; panel buradan okur. (15 Temmuz'da
  // chat.routes.ts'in başka bir sürümü yüklenirken kaybolmuştu; geri eklendi.)
  app.get<{ Params: { id: string } }>('/messages/:id/media', {
    schema: { tags: ['Chat'], summary: 'Proxy a message media file' },
    handler: async (request, reply) => {
      const media = await chatService.getMessageMedia(request.user.hotelId, request.params.id)
      if (!media) return reply.status(404).send({ message: 'Medya bulunamadı' })
      const type = media.contentType.split(';')[0].trim().toLowerCase()
      const inline = INLINE_MEDIA.test(type)
      return reply
        .headers({
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': inline ? 'inline' : `attachment; filename="dosya.${MEDIA_EXT[type] ?? 'bin'}"`,
        })
        .type(inline ? type : 'application/octet-stream')
        .send(media.buffer)
    },
  })

  app.get('/unmatched', {
    schema: { tags: ['Chat'], summary: 'Get conversations with no matched guest' },
    handler: async (request, reply) => {
      const result = await chatService.getUnmatchedConversations(request.user.hotelId)
      return reply.send(result)
    },
  })

  // POST /chat/conversations/:id/match-guest
  app.post<{ Params: { id: string }; Body: any }>(
    '/conversations/:id/match-guest',
    {
      schema: {
        tags: ['Chat'],
        summary: 'Manually match a conversation to a guest',
        body: {
          type: 'object',
          required: ['guestId'],
          properties: {
            guestId: { type: 'string' },
          },
        },
      },
      handler: async (request, reply) => {
        const { guestId } = request.body as { guestId: string }
        const result = await chatService.matchGuest(request.user.hotelId, request.params.id, guestId)
        return reply.send(result)
      },
    },
  )
}

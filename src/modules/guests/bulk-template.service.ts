import { FastifyInstance } from 'fastify'
import { waIdFromPhone } from '../../common/utils/phone'
import { sendTemplateWithName } from '../whatsapp/graph'

// ─────────────────────────────────────────────────────────────
// TOPLU ŞABLON GÖNDERİMİ
// Onaylı bir WhatsApp şablonunu birden çok misafire gönderir.
// İki hedefleme modu:
//   • "staying"  → şu an otelde konaklayanlar (checkIn ≤ now ≤ checkOut)
//   • "selected" → panelde elle seçilen misafirler (guestIds)
//
// Her gönderim ayrı ele alınır: biri başarısız olsa da diğerleri devam eder.
// Sonuçta { sent, failed, skipped, errors } döner.
//
// ⚠️ Şablon mesajları ÜCRETLİDİR. Bu yüzden yalnızca telefonu olanlara
// gönderilir; her misafir için tek gönderim yapılır.
// ─────────────────────────────────────────────────────────────

export interface BulkTemplateResult {
  sent: number
  failed: number
  skipped: number
  total: number
  errors: string[]
}

interface BulkHotel {
  id: string
  waAccessToken: string | null
  waPhoneNumberId: string | null
}

export async function sendBulkTemplate(
  app: FastifyInstance,
  hotelId: string,
  opts: {
    templateName: string
    lang: string
    target: 'staying' | 'selected'
    guestIds?: string[]
  },
): Promise<BulkTemplateResult> {
  const result: BulkTemplateResult = { sent: 0, failed: 0, skipped: 0, total: 0, errors: [] }

  const hotel = (await app.prisma.hotel.findUnique({
    where: { id: hotelId },
    select: { id: true, waAccessToken: true, waPhoneNumberId: true },
  })) as BulkHotel | null

  if (!hotel?.waAccessToken || !hotel.waPhoneNumberId) {
    result.errors.push('WhatsApp yapılandırması eksik (token / phone id).')
    return result
  }

  // Hedef kitleyi belirle
  const now = new Date()
  const where: Record<string, unknown> = { hotelId, isActive: true }
  if (opts.target === 'staying') {
    where.checkInDate = { lte: now }
    where.checkOutDate = { gte: now }
  } else {
    // selected
    if (!opts.guestIds || opts.guestIds.length === 0) {
      result.errors.push('Hiç misafir seçilmedi.')
      return result
    }
    where.id = { in: opts.guestIds }
  }

  const guests = await app.prisma.guest.findMany({
    where,
    select: { id: true, firstName: true, lastName: true, phone: true, language: true },
  })

  result.total = guests.length
  if (guests.length === 0) {
    result.errors.push('Hedef kitlede misafir bulunamadı.')
    return result
  }

  for (const guest of guests) {
    const to = guest.phone ? waIdFromPhone(guest.phone) : ''
    if (!to) {
      result.skipped++
      continue
    }

    let wamid: string | null = null
    try {
      wamid = await sendTemplateWithName(hotel, to, opts.templateName, opts.lang, guest.firstName || 'Misafirimiz')
      result.sent++
    } catch (err) {
      result.failed++
      if (result.errors.length < 5) result.errors.push(`${guest.firstName}: ${(err as Error).message}`)
      continue
    }

    // Başarılı gönderim → konuşma + mesaj kaydı (panelde görünsün)
    try {
      const conv = await app.prisma.conversation.upsert({
        where: { hotelId_waContactId: { hotelId, waContactId: to } },
        create: {
          hotelId,
          waContactId: to,
          guestId: guest.id,
          displayName: `${guest.firstName} ${guest.lastName}`.trim(),
          language: opts.lang,
          lastMessageAt: new Date(),
        },
        update: { lastMessageAt: new Date(), guestId: guest.id },
      })
      await app.prisma.message.create({
        data: {
          conversationId: conv.id,
          hotelId,
          direction: 'OUTBOUND',
          status: 'SENT',
          contentType: 'TEMPLATE',
          body: `[Toplu şablon: ${opts.templateName}]`,
          waMessageId: wamid,
        },
      })
    } catch (err) {
      app.log.warn({ err, guestId: guest.id }, 'Toplu şablon gönderildi ama konuşma kaydı yazılamadı')
    }
  }

  app.log.info({ hotelId, ...result }, 'Toplu şablon gönderimi tamamlandı')
  return result
}

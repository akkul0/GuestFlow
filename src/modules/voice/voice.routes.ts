import crypto from 'crypto'
import { FastifyInstance } from 'fastify'
import { AiService } from '../ai/ai.service'
import { createOrder } from '../orders/order.service'
import { findGuestInRoom } from '../guests/guest-match'
import { knowledgeForAi } from '../knowledge/knowledge.service'

// ─────────────────────────────────────────────────────────────
// SESLİ ASİSTAN (telefon) → StayLine
//
// ElevenLabs ajanı, misafirle konuşurken bu adresi çağırır.
// Gelen talep tıpkı WhatsApp'tan gelmiş gibi işlenir:
//   • departmana eşleştirilir (AI)
//   • aciliyet belirlenir
//   • orders tablosuna PHONE kaynağıyla yazılır
//   • Order Taker'a WhatsApp bildirimi gider
//
// GÜVENLİK: Adres internete açık olduğu için her istekte
// x-voice-secret başlığı beklenir (VOICE_API_SECRET ortam değişkeni).
// Anahtar yoksa/yanlışsa istek reddedilir.
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// OTEL ÇÖZÜMLEME
//
// Çağrının hangi otele ait olduğu ElevenLabs AJAN KİMLİĞİNDEN bulunur
// (hotels.elevenLabsAgentId). Eskiden üç ayrı yerde
// `findFirst({ isActive: true })` vardı: çok otelde bütün telefon
// talepleri ilk aktif otele yazılırdı.
//
// Ajan kimliği gelmezse (ElevenLabs'teki eski araç ayarı göndermiyor
// olabilir): YALNIZCA tek bir otelde ajan tanımlıysa o otel kullanılır.
// İkinci otele ajan tanımlandığı anda bu kestirme kendiliğinden kapanır —
// belirsiz durumda talep yanlış otele yazılmaz, işlenmez ve loglanır.
// ─────────────────────────────────────────────────────────────
// ── ElevenLabs imza doğrulaması ──────────────────────────────
// Başlık biçimi: "t=<unix saniye>,v0=<hex>", hex = HMAC-SHA256(sır, "<t>.<ham gövde>")
// Eski bir isteğin tekrar gönderilmesine karşı zaman damgası 30 dakikayla sınırlı.
const ELEVENLABS_SIGNATURE_TOLERANCE_SEC = 30 * 60

export function verifyElevenLabsSignature(rawBody: string, header: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=')
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()]
    }),
  )
  const timestamp = Number(parts.t)
  const signature = parts.v0
  if (!Number.isFinite(timestamp) || !signature) return false
  if (Math.abs(nowSec - timestamp) > ELEVENLABS_SIGNATURE_TOLERANCE_SEC) return false
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')
  return safeEqual(signature, expected)
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb)
}

export async function resolveVoiceHotel(
  app: FastifyInstance,
  agentId: string | null | undefined,
): Promise<{ id: string } | null> {
  if (agentId) {
    const hotel = await app.prisma.hotel.findFirst({
      where: { elevenLabsAgentId: agentId, isActive: true },
      select: { id: true },
    })
    if (!hotel) app.log.error({ agentId }, 'Sesli asistan: bu ajan hiçbir otele bağlı değil')
    return hotel
  }

  const configured = await app.prisma.hotel.findMany({
    where: { elevenLabsAgentId: { not: null }, isActive: true },
    select: { id: true },
    take: 2,
  })
  if (configured.length === 1) {
    app.log.warn(
      'Sesli asistan: istekte ajan kimliği yok — tek yapılandırılmış otel kullanıldı. ' +
        'ElevenLabs araç ayarına agentId = {{system__agent_id}} ekleyin.',
    )
    return configured[0]
  }
  app.log.error(
    { configuredHotels: configured.length },
    'Sesli asistan: ajan kimliği yok ve otel belirlenemiyor — talep işlenmedi',
  )
  return null
}

// ─────────────────────────────────────────────────────────────
// TEKRAR İŞLEME KİLİDİ
//
// Aynı konuşma hem çağrı sonu webhook'undan hem toplayıcıdan gelebilir.
// Eskiden webhook yolunda kontrol yoktu: ikisi birden açıksa her telefon
// talebi iki kez açılırdı. Kilit konuşma başına, 7 gün geçerli ve atomik
// (SET NX) — iki yol aynı anda gelse bile yalnızca biri kazanır.
// ─────────────────────────────────────────────────────────────
const CLAIM_PREFIX = 'voice:processed:'
const CLAIM_TTL_SECONDS = 7 * 24 * 60 * 60

/** true: bu konuşmayı işleme hakkı bizde. false: başkası işledi/işliyor ya da Redis yok. */
export async function claimConversation(app: FastifyInstance, conversationId: string): Promise<boolean> {
  try {
    const res = await app.redis.set(`${CLAIM_PREFIX}${conversationId}`, '1', 'EX', CLAIM_TTL_SECONDS, 'NX')
    return res === 'OK'
  } catch {
    // Redis yoksa tekrar işleme riskini almamak için atla
    app.log.warn({ conversationId }, 'Redis erişilemedi — konuşma atlandı')
    return false
  }
}

/** İşleme başarısız olursa kilidi bırak: bir sonraki turda yeniden denensin. */
export async function releaseConversation(app: FastifyInstance, conversationId: string): Promise<void> {
  try {
    await app.redis.del(`${CLAIM_PREFIX}${conversationId}`)
  } catch {
    /* kilit 7 gün sonra kendiliğinden düşer */
  }
}

export async function voiceRoutes(app: FastifyInstance) {
  const aiService = new AiService(app)

  // ─────────────────────────────────────────────────────────────
  // GET /voice/context — YEREL SES ASİSTANI İÇİN OTEL BİLGİSİ
  //
  // Sunucudaki ses asistanı (ElevenLabs'in yerine geçen) her çağrının
  // başında otelin adını ve bilgi bankasını buradan alır; ElevenLabs'te bu
  // bilgiler ajanın kendi panelinde elle yazılıydı. Çağrı bitince döküm,
  // ElevenLabs'le aynı biçimde /voice/call-ended'e gönderilir.
  // Otel, ajan kimliğinden (hotels.elevenLabsAgentId) bulunur.
  // ─────────────────────────────────────────────────────────────
  app.get<{ Querystring: { agentId?: string } }>('/context', {
    schema: { tags: ['Voice'], summary: 'Hotel context for the local voice assistant' },
    handler: async (request, reply) => {
      const expected = process.env.VOICE_API_SECRET
      const provided = request.headers['x-voice-secret']
      if (!expected || typeof provided !== 'string' || !safeEqual(provided, expected)) {
        return reply.status(401).send({ ok: false, message: 'Yetkisiz.' })
      }
      const found = await resolveVoiceHotel(app, request.query.agentId)
      if (!found) return reply.status(404).send({ ok: false, message: 'Otel bulunamadı.' })
      const hotel = await app.prisma.hotel.findUnique({
        where: { id: found.id },
        select: { name: true, timezone: true },
      })
      const knowledge = await knowledgeForAi(app, found.id).catch(() => '')
      return reply.send({ ok: true, hotelName: hotel?.name ?? '', timezone: hotel?.timezone ?? 'Europe/Istanbul', knowledge })
    },
  })

  app.post<{
    Body: {
      roomNumber?: string
      requestText?: string
      /** ElevenLabs araç ayarında: {{system__agent_id}} */
      agentId?: string
      callerPhone?: string
    }
  }>('/order', {
    schema: { tags: ['Voice'], summary: 'Create an order from the phone assistant' },
    handler: async (request, reply) => {
      // ── Gizli anahtar kontrolü ──
      const expected = process.env.VOICE_API_SECRET
      if (!expected) {
        app.log.error('VOICE_API_SECRET tanımlı değil — sesli asistan isteği reddedildi')
        return reply.status(503).send({ ok: false, message: 'Sesli asistan yapılandırılmamış.' })
      }
      const provided = request.headers['x-voice-secret']
      if (typeof provided !== 'string' || !safeEqual(provided, expected)) {
        app.log.warn({ ip: request.ip }, 'Sesli asistan: geçersiz anahtar')
        return reply.status(401).send({ ok: false, message: 'Yetkisiz.' })
      }

      const requestText = (request.body.requestText ?? '').trim()
      const roomNumber = (request.body.roomNumber ?? '').trim() || null
      if (!requestText) {
        return reply.status(400).send({ ok: false, message: 'Talep metni boş.' })
      }

      // Otel, ajan kimliğinden çözülür. Gövdedeki hotelId ARTIK KABUL EDİLMEZ:
      // tek ortak anahtarla gelen bir istek istediği otele talep yazabiliyordu.
      const hotel = await resolveVoiceHotel(app, request.body.agentId)
      if (!hotel) return reply.status(404).send({ ok: false, message: 'Otel bulunamadı.' })
      const hotelId = hotel.id

      // Telefonda her saniye hissedilir: misafire hemen onay verilir, talep
      // arka planda departmanına ayrılıp açılır.
      void processCallTranscript(app, aiService, hotelId, [
        { role: 'user', message: `${roomNumber ? `${roomNumber} numaralı odadayım. ` : ''}${requestText}` },
      ])

      // Ajana anında onay — konuşma akıcı kalır
      return reply.send({
        ok: true,
        message: 'Talep kaydedildi.',
      })
    },
  })

  // ─────────────────────────────────────────────────────────────
  // POST /voice/call-ended — ÇAĞRI SONU WEBHOOK'U
  //
  // ElevenLabs, konuşma bittiğinde tüm dökümü buraya gönderir.
  // Talepler burada çıkarılır → misafir konuşma sırasında HİÇ BEKLEMEZ.
  // (Alternatif olan "konuşma ortasında araç çağırma" yöntemi hem
  //  yavaştı hem de model bazen çağırmayı atlıyordu.)
  //
  // Güvenlik: URL'ye ?key=... eklenir (ElevenLabs webhook adresinde).
  // ─────────────────────────────────────────────────────────────
  app.post<{
    Querystring: { key?: string }
    Body: {
      type?: string
      data?: {
        transcript?: { role?: string; message?: string }[]
        conversation_id?: string
        agent_id?: string
        metadata?: { call_duration_secs?: number }
      }
    }
  }>('/call-ended', {
    schema: { tags: ['Voice'], summary: 'ElevenLabs post-call webhook' },
    handler: async (request, reply) => {
      // İki kabul yolu:
      //  1. ElevenLabs imzası (önerilen): ELEVENLABS_WEBHOOK_SECRET tanımlıysa
      //     ElevenLabs-Signature başlığı HMAC ile doğrulanır. Sır hiçbir yerde
      //     açıkça dolaşmaz.
      //  2. Paylaşılan anahtar (eski yol): ?key= ya da x-voice-secret başlığı.
      //     Adresteki anahtar loglarda gizlenir (log-safety.ts → redactUrl).
      const signatureHeader = request.headers['elevenlabs-signature']
      const webhookSecret = process.env.ELEVENLABS_WEBHOOK_SECRET
      let authenticated = false
      if (webhookSecret && typeof signatureHeader === 'string') {
        authenticated = verifyElevenLabsSignature(request.rawBody ?? '', signatureHeader, webhookSecret)
        if (!authenticated) {
          app.log.warn({ ip: request.ip }, 'Çağrı sonu webhook: ElevenLabs imzası geçersiz')
          return reply.status(401).send({ ok: false })
        }
      } else {
        const expected = process.env.VOICE_API_SECRET
        const provided = request.query.key ?? request.headers['x-voice-secret']
        authenticated = !!expected && typeof provided === 'string' && safeEqual(provided, expected)
      }
      if (!authenticated) {
        app.log.warn({ ip: request.ip }, 'Çağrı sonu webhook: geçersiz anahtar')
        return reply.status(401).send({ ok: false })
      }

      // Yalnızca döküm olayını işle (ses olayı ayrı gelir)
      const type = request.body.type
      if (type && type !== 'post_call_transcription') {
        return reply.send({ ok: true, skipped: type })
      }

      const turns = request.body.data?.transcript ?? []
      if (turns.length === 0) {
        return reply.send({ ok: true, skipped: 'boş döküm' })
      }

      const hotel = await resolveVoiceHotel(app, request.body.data?.agent_id)
      if (!hotel) return reply.send({ ok: true, skipped: 'otel belirlenemedi' })

      // Toplayıcı aynı konuşmayı zaten aldıysa ikinci kez açma
      const conversationId = request.body.data?.conversation_id
      if (conversationId && !(await claimConversation(app, conversationId))) {
        return reply.send({ ok: true, skipped: 'zaten işlendi' })
      }

      // ElevenLabs'e HEMEN cevap ver, işi arka planda yap.
      // (Webhook'lar geç cevapta yeniden denenir; işi bekletmeyelim.)
      void (async () => {
        const ok = await processCallTranscript(app, aiService, hotel.id, turns)
        if (!ok && conversationId) await releaseConversation(app, conversationId)
      })()
      return reply.send({ ok: true })
    },
  })
}

/** Çağrı dökümünü işler: talepleri açar. false = hata, tekrar denenmeli. */
export async function processCallTranscript(
  app: FastifyInstance,
  aiService: AiService,
  hotelId: string,
  turns: { role?: string; message?: string }[],
): Promise<boolean> {
  try {
    if (!turns.some((t) => t.role === 'user' && t.message?.trim())) return true // misafir konuşmamış
    const transcript = turns
      .filter((t) => t.message)
      .map((t) => `${t.role === 'user' ? 'Misafir' : 'Asistan'}: ${t.message}`)
      .join('\n')
    const departments = await app.prisma.department.findMany({
      where: { hotelId, isActive: true }, select: { key: true, name: true, keywords: true },
    })
    const call = await aiService.understandCall(transcript, departments)
    const guest = call.roomNumber ? await findGuestInRoom(app, hotelId, call.roomNumber) : null
    const base = { hotelId, guestId: guest?.id ?? null, roomNumber: call.roomNumber, source: 'PHONE' as const }

    for (const r of call.requests) {
      await createOrder(app, { ...base, text: r.text, departmentKey: r.department, urgency: r.urgency, isRequest: true, isComplaint: r.complaint })
    }
    if (call.complaint) {
      await createOrder(app, { ...base, text: call.complaint, departmentKey: 'OTHER', urgency: 'MEDIUM', isRequest: false, isComplaint: true })
    }
    app.log.info({ hotelId, requests: call.requests.length }, 'Telefon görüşmesi işlendi')
    return true
  } catch (err) {
    app.log.error({ err, hotelId }, 'Çağrı dökümü işlenemedi')
    return false
  }
}

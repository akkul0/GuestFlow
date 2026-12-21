import { FastifyInstance } from 'fastify'
import { raiseAlertInBackground } from '../../common/utils/alerts'
import { createError } from '../../common/utils/errors'
import { GraphError, sendTemplate, sendText, WaAccount } from './graph'

/** Panelden gönderilen mesajlar: Meta hatalarını personelin anlayacağı dile çevirir. */
export class WhatsAppService {
  constructor(private app: FastifyInstance) {}

  async sendMessage(
    conversation: { waContactId: string; hotel: WaAccount },
    payload: { body?: string; templateName?: string; templateData?: Record<string, unknown> | null },
  ): Promise<string> {
    const { hotel } = conversation
    if (!hotel.waPhoneNumberId || !hotel.waAccessToken) {
      throw createError(503, 'Bu otelin WhatsApp bağlantısı kurulmamış')
    }
    const to = conversation.waContactId.replace(/\D/g, '')
    try {
      if (payload.templateName) {
        const td = (payload.templateData ?? {}) as { language?: string; variables?: unknown[]; params?: unknown[] }
        const vars = (td.variables ?? td.params ?? []).map((v) => String(v ?? ''))
        return (await sendTemplate(hotel, to, payload.templateName, td.language ?? 'tr', vars)) ?? 'unknown'
      }
      return (await sendText(hotel, to, payload.body ?? '')) ?? 'unknown'
    } catch (err) {
      if (!(err instanceof GraphError)) throw createError(502, 'Meta\'ya ulaşılamadı. Birazdan tekrar deneyin.')
      const text = [err.message, err.details].filter(Boolean).join(' — ')
      this.app.log.error({ code: err.code, details: err.details, status: err.status }, 'WhatsApp gönderimi başarısız')
      // Token geçersiz (190), izin yok (10, 200), hesap kilitli (131031) ya da engelli (368)
      if (err.code && [190, 10, 200, 131031, 368].includes(err.code)) {
        raiseAlertInBackground(this.app, {
          key: `wa-auth:${hotel.waPhoneNumberId}`,
          title: 'WhatsApp gönderimi yetki hatası veriyor',
          detail: 'Mesajlar misafire gitmiyor. Panelde WhatsApp sayfasından durum kontrol edilmeli, gerekirse yeniden bağlanmalı.',
          context: { numaraKimligi: hotel.waPhoneNumberId, metaKodu: err.code },
        })
      }
      if (err.code === 131047) {
        throw createError(409, 'WhatsApp 24 saat kuralı: Misafir 24 saattir yazmadığı için serbest mesaj iletilemiyor. Onaylı bir şablon kullanın.')
      }
      throw createError(502, `WhatsApp: ${text}`)
    }
  }
}

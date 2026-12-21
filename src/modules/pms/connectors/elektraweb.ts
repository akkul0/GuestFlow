import { addDays, localClock } from '../../../common/utils/time'
import { pmsRequest } from '../http'
import { rowToStay } from '../pick'
import { Connector, ConnectorContext, PmsError, Stay, StayStatus } from '../types'

// Elektraweb Booking API (bookingapi.elektraweb.com). Otel içi uçlar otel
// kullanıcısı (kullanıcı kodu + parola) ya da API anahtarı ister.

const base = () => (process.env.PMS_ELEKTRA_URL ?? 'https://bookingapi.elektraweb.com').replace(/\/+$/, '')

async function login({ config, secrets }: ConnectorContext): Promise<string> {
  if (secrets.apiKey) return secrets.apiKey
  if (!config.usercode || !secrets.password) throw new PmsError('Elektraweb: kullanıcı kodu ve parola ya da API anahtarı girilmeli')
  const { json } = await pmsRequest(`${base()}/login`, {
    label: 'Elektraweb girişi',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ 'hotel-id': Number(config.hotelId) || config.hotelId, usercode: config.usercode, password: secrets.password }),
  })
  const token =
    json?.token ?? json?.access_token ?? json?.['access-token'] ?? json?.jwt ?? json?.data?.token ?? json?.data?.access_token ??
    (typeof json === 'string' ? json : null)
  if (!token) throw new PmsError(`Elektraweb girişi başarısız: ${json?.message ?? 'cevapta oturum anahtarı yok'}`)
  return token
}

function rowsOf(json: any): any[] {
  if (Array.isArray(json)) return json
  if (json?.success === false) throw new PmsError(`Elektraweb: ${json.message ?? 'liste verilmedi'}`)
  for (const key of ['reservation-list', 'reservations', 'data', 'rows']) if (Array.isArray(json?.[key])) return json[key]
  // Beklenmedik biçimi "otel boş" sanmak bütün misafirleri çıkışa düşürürdü
  throw new PmsError('Elektraweb: cevap beklenen biçimde değil')
}

export const elektraweb: Connector = {
  key: 'ELEKTRAWEB',
  name: 'Elektraweb',
  mode: 'pull',
  description: 'Konaklayanları ve yaklaşan girişleri Elektraweb Booking API üzerinden çeker.',
  fields: [
    { key: 'hotelId', label: 'Elektraweb otel numarası', type: 'text', required: true, placeholder: '12345' },
    { key: 'usercode', label: 'Kullanıcı kodu', type: 'text', help: 'Yalnızca rezervasyon görme yetkisi olan ayrı bir kullanıcı açtırın.' },
    { key: 'password', label: 'Parola', type: 'password', secret: true },
    { key: 'apiKey', label: 'API anahtarı', type: 'password', secret: true, help: 'Elektraweb anahtar verdiyse kullanıcı kodu ve parola gerekmez.' },
    { key: 'mapping', label: 'Alan eşlemesi', type: 'mapping', help: 'Test sonucunda oda ya da telefon boş görünüyorsa doğru alan adını yazın.' },
  ],
  async fetch(ctx) {
    const { config } = ctx
    if (!config.hotelId) throw new PmsError('Elektraweb otel numarası girilmeli')
    const token = await login(ctx)
    const list = async (path: string) =>
      rowsOf(
        (
          await pmsRequest(`${base()}/hotel/${encodeURIComponent(config.hotelId)}/${path}`, {
            label: 'Elektraweb',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          })
        ).json,
      )
    const today = localClock(new Date(), ctx.timezone).date
    const warnings: string[] = []
    const stays = new Map<string, Stay>()
    const add = (rows: any[], status: StayStatus) => {
      let bad = 0
      for (const row of rows) {
        const stay = rowToStay(row, status, config.mapping)
        if (!stay) bad++
        // Konaklayan kaydı, aynı rezervasyonun "gelecek" kaydından önceliklidir
        else if (!stays.has(stay.externalId)) stays.set(stay.externalId, { ...stay, status })
      }
      if (bad) warnings.push(`${bad} kayıtta rezervasyon numarası okunamadı`)
      return bad
    }
    const bad = add(await list('reservation-in-house'), 'IN_HOUSE')
    try {
      add(await list(`reservation-list?from-check-in=${today}&to-check-in=${addDays(today, 2)}&reservation-status=Reservation`), 'RESERVED')
      add(await list(`reservation-list?from-check-in=${today}&to-check-in=${addDays(today, 2)}&reservation-status=Cancelled`), 'CANCELLED')
    } catch (err) {
      if (!(err instanceof PmsError)) throw err
      warnings.push(`Yaklaşan girişler alınamadı (${err.message})`)
    }
    return { stays: [...stays.values()], complete: bad === 0, warnings }
  },
}

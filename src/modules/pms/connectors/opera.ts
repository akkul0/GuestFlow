import { addDays, localClock } from '../../../common/utils/time'
import { pmsRequest } from '../http'
import { properCase } from '../pick'
import { parseDate, Connector, ConnectorContext, PmsError, Stay, staySchema, StayStatus } from '../types'

// Oracle OPERA Cloud (OHIP). Otel, Oracle portalında uygulama açıp anahtarını
// ve entegrasyon kullanıcısını verir.

const PAGE = 200
const tokens = new Map<string, { token: string; until: number }>()

async function token({ config, secrets }: ConnectorContext, force = false): Promise<string> {
  const key = `${config.host}|${config.clientId}|${config.username ?? ''}`
  const hit = tokens.get(key)
  if (!force && hit && hit.until > Date.now()) return hit.token
  const password = Boolean(config.username && secrets.password)
  const { json } = await pmsRequest(`${String(config.host).replace(/\/+$/, '')}/oauth/v1/tokens`, {
    label: 'OPERA girişi',
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-app-key': secrets.appKey ?? '',
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${secrets.clientSecret}`).toString('base64')}`,
      ...(config.enterpriseId && { enterpriseId: config.enterpriseId }),
    },
    body: new URLSearchParams(
      password
        ? { grant_type: 'password', username: config.username, password: secrets.password }
        : { grant_type: 'client_credentials', scope: 'urn:opc:hgbu:ws:__myscopes__' },
    ).toString(),
  })
  if (!json?.access_token) throw new PmsError('OPERA girişi başarısız')
  // Bitmesine 2 dakika kala yenilenir
  tokens.set(key, { token: json.access_token, until: Date.now() + (Number(json.expires_in ?? 3600) - 120) * 1000 })
  return json.access_token
}

const phoneOf = (g: any): string | undefined =>
  g?.phoneNumber ??
  (g?.telephones?.telephoneInfo ?? [])
    .map((t: any) => t?.telephone)
    .sort((a: any, b: any) => Number(/mobile/i.test(b?.phoneUseType ?? '')) - Number(/mobile/i.test(a?.phoneUseType ?? '')))[0]?.phoneNumber

function toStay(r: any, status: StayStatus): { stay: Stay; profileId?: string } | null {
  const ids: any[] = r?.reservationIdList ?? []
  const g = r?.reservationGuest ?? {}
  const parsed = staySchema.safeParse({
    externalId: (ids.find((i) => i?.type === 'Reservation') ?? ids[0])?.id,
    status,
    firstName: properCase(g.givenName, g.nationality),
    lastName: properCase(g.surname, g.nationality),
    phone: phoneOf(g),
    email: typeof g.email === 'string' ? g.email : undefined,
    nationality: typeof g.nationality === 'string' ? g.nationality : g.address?.country?.code,
    language: g.language,
    roomNumber: r?.roomStay?.roomId,
    checkIn: parseDate(r?.roomStay?.arrivalDate ?? '') ?? undefined,
    checkOut: parseDate(r?.roomStay?.departureDate ?? '') ?? undefined,
    reservationNo: ids.find((i) => i?.type === 'Confirmation')?.id,
    agency: r?.reservationProfiles?.find?.((p: any) => /agent/i.test(p?.type ?? ''))?.name,
    vip: g.vip ? true : undefined,
  })
  return parsed.success ? { stay: parsed.data, profileId: g.id ? String(g.id) : undefined } : null
}

export const opera: Connector = {
  key: 'OPERA',
  name: 'Oracle OPERA Cloud',
  mode: 'pull',
  description: 'Konaklayanları ve bugünkü girişleri Oracle Hospitality API üzerinden çeker.',
  fields: [
    { key: 'host', label: 'Ağ geçidi adresi', type: 'url', required: true, placeholder: 'https://…hospitality-api.….oraclecloud.com' },
    { key: 'hotelId', label: 'OPERA otel kodu', type: 'text', required: true },
    { key: 'clientId', label: 'İstemci kimliği', type: 'text', required: true },
    { key: 'clientSecret', label: 'İstemci sırrı', type: 'password', secret: true, required: true },
    { key: 'appKey', label: 'Uygulama anahtarı', type: 'password', secret: true, required: true },
    { key: 'enterpriseId', label: 'Enterprise ID', type: 'text', help: 'Yeni tip (kullanıcısız) girişte gerekir.' },
    { key: 'username', label: 'Entegrasyon kullanıcısı', type: 'text', help: 'Eski tip girişte gerekir.' },
    { key: 'password', label: 'Entegrasyon parolası', type: 'password', secret: true },
  ],
  async fetch(ctx) {
    const { config, secrets } = ctx
    for (const [k, label] of [['host', 'Ağ geçidi adresi'], ['hotelId', 'OPERA otel kodu'], ['clientId', 'İstemci kimliği']] as const) {
      if (!config[k]) throw new PmsError(`${label} girilmeli`)
    }
    if (!secrets.clientSecret || !secrets.appKey) throw new PmsError('İstemci sırrı ve uygulama anahtarı girilmeli')
    const host = String(config.host).replace(/\/+$/, '')
    let bearer = await token(ctx)
    const get = async (path: string) => {
      const call = () =>
        pmsRequest(`${host}${path}`, {
          label: 'OPERA',
          headers: { Authorization: `Bearer ${bearer}`, 'x-app-key': secrets.appKey, 'x-hotelid': String(config.hotelId), Accept: 'application/json' },
        })
      try {
        return (await call()).json
      } catch (err) {
        // Anahtar erken geçersiz olmuşsa bir kez yenile
        if (!(err instanceof PmsError) || !err.message.includes('(401)')) throw err
        bearer = await token(ctx, true)
        return (await call()).json
      }
    }

    const warnings: string[] = []
    let complete = true
    const found = new Map<string, { stay: Stay; profileId?: string }>()
    const load = async (query: string, status: StayStatus) => {
      for (let offset = 0, page = 0; page < 25; page++) {
        const json = await get(`/rsv/v1/hotels/${encodeURIComponent(config.hotelId)}/reservations?${query}&limit=${PAGE}&offset=${offset}`)
        const rows: any[] = json?.reservations?.reservationInfo ?? []
        for (const r of rows) {
          const x = toStay(r, status)
          if (!x) complete = false
          else if (!found.has(x.stay.externalId)) found.set(x.stay.externalId, x)
        }
        if (!json?.reservations?.hasMore || !rows.length) return
        offset += rows.length
      }
      complete = false
      warnings.push('Liste çok uzun, tamamı alınamadı')
    }
    await load('searchType=InHouse', 'IN_HOUSE')
    const today = localClock(new Date(), ctx.timezone).date
    await load(`searchType=Arrival&arrivalStartDate=${today}&arrivalEndDate=${addDays(today, 2)}`, 'RESERVED').catch((err) => {
      if (!(err instanceof PmsError)) throw err
      warnings.push(`Yaklaşan girişler alınamadı (${err.message})`)
    })

    // Rezervasyon listesinde telefon çoğu zaman yoktur; profilden okunur.
    // Telefonunu zaten bildiğimiz misafir için tekrar sorulmaz.
    const missing = [...found.values()].filter((x) => !x.stay.phone && x.profileId && !ctx.hasPhone?.(x.stay.externalId)).slice(0, 300)
    let failed = 0
    for (let i = 0; i < missing.length; i += 5) {
      await Promise.all(
        missing.slice(i, i + 5).map(async (x) => {
          try {
            const p = await get(`/crm/v1/profiles/${encodeURIComponent(x.profileId!)}?fetchInstructions=Communication`)
            x.stay.phone = phoneOf(p?.profileDetails) ?? x.stay.phone
          } catch {
            failed++
          }
        }),
      )
    }
    if (failed) warnings.push(`${failed} misafirin telefonu okunamadı`)
    return { stays: [...found.values()].map((x) => x.stay), complete, warnings }
  },
}

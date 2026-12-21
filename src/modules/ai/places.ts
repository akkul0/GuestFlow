// ─────────────────────────────────────────────────────────────
// ÇEVREDEKİ YERLER (eczane, market, ATM…)
// Google anahtarı çalışıyorsa Google, değilse ücretsiz OpenStreetMap.
// Neyin aranacağına yapay zekâ karar verir (understand.ts). Eskiden kelime
// aranıyordu: "akşam yemeği kaçta?" sorusu "yemek" geçtiği için otel dışındaki
// restoranları getiriyor, cevap hem gecikiyor hem saçmalıyordu.
// ─────────────────────────────────────────────────────────────

export const PLACE_KINDS = ['pharmacy', 'supermarket', 'restaurant', 'atm', 'hospital', 'cafe'] as const
export type PlaceKind = (typeof PLACE_KINDS)[number]

const LABEL: Record<PlaceKind, string> = {
  pharmacy: 'eczane', supermarket: 'market', restaurant: 'restoran', atm: 'ATM/banka', hospital: 'hastane', cafe: 'kafe',
}
const OSM_SELECTOR: Record<PlaceKind, string> = {
  pharmacy: 'nwr[amenity=pharmacy]',
  supermarket: 'nwr[shop~"^(supermarket|convenience)$"]',
  restaurant: 'nwr[amenity=restaurant]',
  atm: 'nwr[amenity~"^(atm|bank)$"]',
  hospital: 'nwr[amenity~"^(hospital|clinic)$"]',
  cafe: 'nwr[amenity=cafe]',
}
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
]

export interface HotelGeo {
  lat: number
  lon: number
  area: string
}

export function geoOf(hotel: { latitude?: number | null; longitude?: number | null; address?: string | null }): HotelGeo | null {
  if (hotel?.latitude == null || hotel?.longitude == null) return null
  return { lat: hotel.latitude, lon: hotel.longitude, area: (hotel.address ?? '').trim() }
}

type Log = { warn: (o: object, m: string) => void }
const cache = new Map<string, { text: string; at: number }>()
const TTL = 12 * 3600_000

export function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180
  const h =
    Math.sin(((bLat - aLat) * rad) / 2) ** 2 +
    Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLon - aLon) * rad) / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
}

const km = (n: number) => `${Math.round(n * 10) / 10} km`

async function fromGoogle(kind: PlaceKind, geo: HotelGeo, key: string): Promise<string[] | null> {
  const res = await fetch(
    `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${geo.lat},${geo.lon}&rankby=distance&type=${kind}&key=${key}&language=tr`,
    { signal: AbortSignal.timeout(5000) },
  )
  const data: any = await res.json()
  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') throw new Error(`Google: ${data.status}`)
  return (data.results ?? []).slice(0, 3).map((p: any) => {
    const loc = p.geometry?.location
    const open = p.opening_hours?.open_now === true ? ', şu an açık' : p.opening_hours?.open_now === false ? ', şu an kapalı' : ''
    return `${p.name} — ${loc ? km(distanceKm(geo.lat, geo.lon, loc.lat, loc.lng)) : ''}${open} — https://www.google.com/maps/search/?api=1&query=${loc?.lat},${loc?.lng}`
  })
}

async function fromOsm(kind: PlaceKind, geo: HotelGeo): Promise<string[]> {
  const query = `[out:json][timeout:8];${OSM_SELECTOR[kind]}(around:6000,${geo.lat},${geo.lon});out center 60;`
  const data: any = await Promise.any(
    OVERPASS.map(async (url) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'StayLine/2.0 (+https://stayline.net)' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error(`${url} ${res.status}`)
      return res.json()
    }),
  )
  return (data.elements ?? [])
    .map((e: any) => ({ name: e.tags?.name, lat: e.lat ?? e.center?.lat, lon: e.lon ?? e.center?.lon }))
    .filter((y: any) => y.name && y.lat != null && y.lon != null)
    .map((y: any) => ({ ...y, d: distanceKm(geo.lat, geo.lon, y.lat, y.lon) }))
    .sort((a: any, b: any) => a.d - b.d)
    .slice(0, 3)
    .map((y: any) => `${y.name} — ${km(y.d)} — https://www.google.com/maps/search/?api=1&query=${y.lat},${y.lon}`)
}

/** İsteme eklenecek hazır metin; bulunamazsa boş. */
export async function nearbyText(kind: PlaceKind, geo: HotelGeo | null, log?: Log): Promise<string> {
  if (!geo) return ''
  const key = `${kind}:${geo.lat},${geo.lon}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL) return hit.text

  let lines: string[] = []
  const google = process.env.GOOGLE_PLACES_API_KEY
  if (google) {
    try {
      lines = (await fromGoogle(kind, geo, google)) ?? []
    } catch (err) {
      log?.warn({ sebep: String((err as Error).message) }, 'Google Places kullanılamadı; OpenStreetMap deneniyor')
    }
  }
  if (!lines.length) {
    try {
      lines = await fromOsm(kind, geo)
    } catch {
      log?.warn({ kind }, 'Yakın yer araması başarısız')
    }
  }
  if (!lines.length) return ''
  const text = `Otele en yakın ${LABEL[kind]} seçenekleri (kuş uçuşu mesafe):\n${lines.map((l) => `- ${l}`).join('\n')}`
  cache.set(key, { text, at: Date.now() })
  return text
}

/** Adı bilinen bir yere yol tarifi: ücretsiz, anahtar gerektirmeyen harita bağlantısı. */
export function directionsText(placeName: string, geo: HotelGeo | null): string {
  if (!geo) return ''
  const q = encodeURIComponent(geo.area ? `${placeName}, ${geo.area}` : placeName)
  return `"${placeName}" için otelden yol tarifi bağlantısı: https://www.google.com/maps/dir/?api=1&origin=${geo.lat},${geo.lon}&destination=${q}`
}

const weatherCache = new Map<string, { text: string; at: number }>()
export async function weatherText(geo: HotelGeo | null): Promise<string> {
  const key = process.env.OPENWEATHER_API_KEY
  if (!geo || !key) return ''
  const id = `${geo.lat},${geo.lon}`
  const hit = weatherCache.get(id)
  if (hit && Date.now() - hit.at < 15 * 60_000) return hit.text
  try {
    const res = await fetch(
      `https://api.openweathermap.org/data/2.5/weather?lat=${geo.lat}&lon=${geo.lon}&appid=${key}&units=metric&lang=tr`,
      { signal: AbortSignal.timeout(3000) },
    )
    const d: any = await res.json()
    const text = `Hava: ${Math.round(d.main.temp)}°C (hissedilen ${Math.round(d.main.feels_like)}°C), ${d.weather[0]?.description ?? ''}, rüzgâr ${Math.round(d.wind.speed * 3.6)} km/sa`
    weatherCache.set(id, { text, at: Date.now() })
    return text
  } catch {
    return hit?.text ?? ''
  }
}

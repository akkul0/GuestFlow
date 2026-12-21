import { parseDate, splitName, staySchema, statusFromText, Stay, StayStatus } from './types'

// Otel yazılımları aynı bilgiye farklı ad verir ("room-no", "RoomNumber",
// "OdaNo"). Ad, ayraç ve büyük/küçük harf gözetmeden aranır.

const norm = (k: string) => k.toLocaleLowerCase('en').replace(/[^a-z0-9]/g, '')

/** "a.b.0.c" yolunu izler; parça adlarında ayraç/harf farkı önemsizdir. */
export function at(obj: any, path: string): any {
  let cur = obj
  for (const part of path.split('.').filter(Boolean)) {
    if (cur === null || cur === undefined) return undefined
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)]
      continue
    }
    if (typeof cur !== 'object') return undefined
    cur = part in cur ? cur[part] : cur[Object.keys(cur).find((k) => norm(k) === norm(part)) ?? '']
  }
  return cur
}

export const FIELD_NAMES = [
  'externalId', 'fullName', 'firstName', 'lastName', 'phone', 'email', 'roomNumber', 'checkIn', 'checkOut',
  'status', 'reservationNo', 'nationality', 'language', 'agency', 'vip',
] as const
export type FieldName = (typeof FIELD_NAMES)[number]

const CANDIDATES: Record<FieldName, string[]> = {
  externalId: ['reservationId', 'resId', 'resNo', 'externalId', 'bookingId', 'id'],
  fullName: ['guestNames', 'guestName', 'fullName', 'nameSurname', 'adSoyad', 'misafir', 'name'],
  firstName: ['firstName', 'givenName', 'guestFirstName', 'contactFirstName', 'ad', 'adi'],
  lastName: ['lastName', 'surname', 'familyName', 'guestLastName', 'contactLastName', 'soyad', 'soyadi'],
  phone: ['mobilePhone', 'phone', 'phoneNumber', 'contactPhone', 'guestPhone', 'gsm', 'mobile', 'mobileNo', 'telephone', 'telefon', 'cepTelefonu', 'tel'],
  email: ['email', 'eMail', 'contactEmail', 'guestEmail', 'eposta', 'mail'],
  roomNumber: ['roomNo', 'roomNumber', 'roomName', 'roomId', 'odaNo', 'oda', 'room'],
  checkIn: ['checkIn', 'checkInDate', 'arrivalDate', 'arrival', 'girisTarihi', 'giris'],
  checkOut: ['checkOut', 'checkOutDate', 'departureDate', 'departure', 'cikisTarihi', 'cikis'],
  status: ['reservationStatus', 'status', 'state', 'durum'],
  reservationNo: ['voucherNo', 'reservationNo', 'confirmationNumber', 'reservationNumber', 'voucher'],
  nationality: ['nationality', 'nation', 'countryCode', 'country', 'uyruk'],
  language: ['language', 'lang', 'dil'],
  agency: ['agencyName', 'agency', 'agent', 'travelAgent', 'acenta', 'acente'],
  vip: ['vip', 'isVip', 'vipCode'],
}

export function readField(row: any, field: FieldName, mapping: Record<string, string> = {}): any {
  if (mapping[field]) return at(row, mapping[field])
  for (const name of CANDIDATES[field]) {
    const v = at(row, name)
    if (v !== undefined && v !== null && v !== '' && typeof v !== 'object') return v
  }
  return undefined
}

/** Otel programları adları genelde BÜYÜK HARF tutar; misafire "Sayın YILMAZ" yazılmasın. */
export function properCase(name: unknown, nationality?: unknown): string | undefined {
  if (name === null || name === undefined) return undefined
  const s = String(name).trim()
  if (s.length < 3 || s !== s.toLocaleUpperCase('tr') && s !== s.toUpperCase()) return s
  // Türkçede I→ı, İ→i; diğer dillerde I→i
  const tr = /^t(r|ur|ürk|urk)/i.test(String(nationality ?? '')) || /[ĞŞİ]/.test(s)
  const l = tr ? 'tr' : 'en'
  return s.toLocaleLowerCase(l).replace(/(^|[\s'’-])(\p{L})/gu, (_, a, c) => a + c.toLocaleUpperCase(l))
}

/** Ham satırı konaklamaya çevirir; kimliği yoksa null. */
export function rowToStay(row: any, fallback: StayStatus, mapping: Record<string, string> = {}): Stay | null {
  const get = (f: FieldName) => readField(row, f, mapping)
  const full = splitName(get('fullName'))
  const status = get('status')
  const vip = get('vip')
  const parsed = staySchema.safeParse({
    externalId: get('externalId'),
    status: status === undefined ? fallback : statusFromText(status, fallback),
    firstName: properCase(get('firstName') ?? full.firstName, get('nationality')),
    lastName: properCase(get('lastName') ?? full.lastName, get('nationality')),
    phone: get('phone'),
    email: get('email'),
    nationality: get('nationality'),
    language: get('language'),
    roomNumber: get('roomNumber'),
    checkIn: parseDate(get('checkIn') ?? '') ?? undefined,
    checkOut: parseDate(get('checkOut') ?? '') ?? undefined,
    reservationNo: get('reservationNo'),
    agency: get('agency'),
    vip: vip === undefined ? undefined : !/^(0|false|no|hayir|hayır|n)$/i.test(String(vip)),
  })
  return parsed.success ? parsed.data : null
}

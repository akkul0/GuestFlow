import { z } from 'zod'

// ─────────────────────────────────────────────────────────────
// PMS'TEN GELEN KONAKLAMA — ortak biçim
// Her bağlayıcı kendi verisini buna çevirir; eşitleme yalnızca bunu bilir.
// ─────────────────────────────────────────────────────────────

export const STAY_STATUSES = ['RESERVED', 'IN_HOUSE', 'CHECKED_OUT', 'CANCELLED'] as const
export type StayStatus = (typeof STAY_STATUSES)[number]

const optionalText = (max: number) =>
  z.preprocess((v) => (v === null || v === undefined || String(v).trim() === '' ? undefined : String(v).trim().slice(0, max)), z.string().optional())
const optionalDate = z.preprocess((v) => {
  if (v === null || v === undefined || v === '') return undefined
  const d = parseDate(v)
  return d ?? undefined
}, z.date().optional())

export const staySchema = z.object({
  externalId: z.preprocess((v) => (v === null || v === undefined ? v : String(v).trim()), z.string().min(1).max(100)),
  status: z.enum(STAY_STATUSES).default('IN_HOUSE'),
  firstName: optionalText(100),
  lastName: optionalText(100),
  phone: optionalText(40),
  email: optionalText(200),
  nationality: optionalText(60),
  language: optionalText(10),
  roomNumber: optionalText(20),
  checkIn: optionalDate,
  checkOut: optionalDate,
  reservationNo: optionalText(60),
  agency: optionalText(120),
  vip: z.boolean().optional(),
  companions: z.array(z.object({ firstName: optionalText(100), lastName: optionalText(100), phone: optionalText(40) })).max(12).optional(),
})
export type Stay = z.infer<typeof staySchema>

/** ISO, "GG.AA.YYYY", "GG/AA/YYYY" ve "2024-01-08 05:06:47.0" biçimlerini okur. */
export function parseDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v
  const s = String(v).trim()
  const tr = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}):(\d{2}))?/)
  if (tr) return valid(new Date(Date.UTC(+tr[3], +tr[2] - 1, +tr[1], +(tr[4] ?? 0), +(tr[5] ?? 0))))
  const day = s.match(/^(\d{4}-\d{2}-\d{2})$/)
  if (day) return valid(new Date(`${day[1]}T00:00:00Z`))
  return valid(new Date(s.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)?$/, '$1T$2')))
}
const valid = (d: Date) => (Number.isNaN(d.getTime()) ? null : d)

/** Tek alanda gelen adı ayırır: "YILMAZ, AHMET" ya da "Ahmet Can Yılmaz". */
export function splitName(full: string | null | undefined): { firstName?: string; lastName?: string } {
  const s = (full ?? '').replace(/\b(mr|mrs|ms|bay|bayan|herr|frau)\b\.?/gi, '').replace(/\s+/g, ' ').trim()
  if (!s) return {}
  if (s.includes(',')) {
    const [last, first] = s.split(',', 2).map((x) => x.trim())
    return { firstName: first || undefined, lastName: last || undefined }
  }
  const parts = s.split(' ')
  return parts.length === 1 ? { lastName: parts[0] } : { firstName: parts.slice(0, -1).join(' '), lastName: parts.at(-1) }
}

const STATUS_WORDS: [RegExp, StayStatus][] = [
  [/cancel|iptal|no.?show|void/, 'CANCELLED'],
  [/check(ed)?.?out|departed|cikis|ayril/, 'CHECKED_OUT'],
  [/in.?house|check(ed)?.?in|konakl|iceride|icerde|giris yapti|started|due.?out/, 'IN_HOUSE'],
  [/reserv|confirm|due.?in|arrival|rezerv|waiting|bekl|definite/, 'RESERVED'],
]
export function statusFromText(v: unknown, fallback: StayStatus): StayStatus {
  // "İçeride" → "iceride": Türkçe harfler ve büyük I/İ farkı eşleşmeyi bozmasın
  const s = String(v ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ı/g, 'i')
  return STATUS_WORDS.find(([re]) => re.test(s))?.[1] ?? fallback
}

export interface ConnectorContext {
  config: Record<string, any>
  secrets: Record<string, string>
  timezone: string
  /** Bu rezervasyonun telefonu bizde zaten var mı? (gereksiz sorguyu önler) */
  hasPhone?: (externalId: string) => boolean
}

export interface FetchResult {
  stays: Stay[]
  /**
   * true: liste, oteldeki konaklayanların TAMAMI. Listede artık olmayan
   * misafir çıkış yapmış sayılır.
   */
  complete: boolean
  warnings: string[]
}

export interface ConnectorField {
  key: string
  label: string
  type: 'text' | 'password' | 'url' | 'number' | 'mapping'
  required?: boolean
  secret?: boolean
  help?: string
  placeholder?: string
}

export interface Connector {
  key: string
  name: string
  mode: 'pull' | 'push'
  description: string
  fields: ConnectorField[]
  fetch?: (ctx: ConnectorContext) => Promise<FetchResult>
}

/** Personele gösterilebilecek, sebebi belli hata. */
export class PmsError extends Error {}

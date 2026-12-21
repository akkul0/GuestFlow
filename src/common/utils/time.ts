// ─────────────────────────────────────────────────────────────
// OTELİN YEREL SAATİ
// Eskiden üç ayrı yerde "UTC+3" elle ekleniyordu ve otelin `timezone` alanı
// hiç kullanılmıyordu: Türkiye dışındaki bir otelde vardiyalar kayardı.
// ─────────────────────────────────────────────────────────────

export const DEFAULT_TZ = 'Europe/Istanbul'

export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz) return DEFAULT_TZ
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return DEFAULT_TZ
  }
}

export interface LocalClock {
  /** YYYY-MM-DD */
  date: string
  /** Gece yarısından beri geçen dakika (0..1439) */
  minutes: number
  /** 0 = Pazar */
  weekday: number
}

export function localClock(at: Date = new Date(), tz?: string | null): LocalClock {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTimeZone(tz),
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at).map((p) => [p.type, p.value]),
  )
  const date = `${parts.year}-${parts.month}-${parts.day}`
  return {
    date,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
  }
}

/** "@db.Date" kolonlarında kullanılan biçim: yerel takvim günü, UTC gece yarısı. */
export function dateOnly(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`)
}

export function addDays(ymd: string, days: number): string {
  const d = dateOnly(ymd)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function humanNow(tz?: string | null, at: Date = new Date()): string {
  return at.toLocaleString('tr-TR', {
    timeZone: safeTimeZone(tz),
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

/**
 * Yalnızca tarih olarak girilen çıkış günü o gün boyunca geçerlidir. Gece
 * yarısı olarak bırakılırsa misafir, çıkış sabahı odasındayken "çıkmış" sayılır.
 */
export function endOfStay(d: Date): Date {
  return d.getTime() % 86_400_000 === 0 ? new Date(d.getTime() + 21 * 3600_000 - 1000) : d
}

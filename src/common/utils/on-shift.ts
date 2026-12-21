import { FastifyInstance } from 'fastify'
import { addDays, dateOnly, localClock } from './time'

// ─────────────────────────────────────────────────
// VARDİYADAKİ PERSONEL
// Bir talep açıldığında bildirimin kime gideceğini belirler: talebin
// departmanında ŞU AN vardiyada olan çalışanlar. WhatsApp, telefon ve elle
// açılan taleplerin hepsi bu tek fonksiyonu kullanır (eskiden üç kopyası vardı).
// Gece vardiyaları (23:00–07:00) gün aşar: bugünün ve dünün atamalarına bakılır.
// ─────────────────────────────────────────────────

export interface OnShiftUser {
  id: string
  firstName: string
  lastName: string
  whatsappPhone: string | null
}

export async function getOnShiftUsers(
  app: FastifyInstance,
  hotelId: string,
  departmentId: string,
  at: Date = new Date(),
): Promise<OnShiftUser[]> {
  const hotel = await app.prisma.hotel.findUnique({ where: { id: hotelId }, select: { timezone: true } })
  const { date, minutes } = localClock(at, hotel?.timezone)
  const today = dateOnly(date)
  const yesterday = dateOnly(addDays(date, -1))

  const shifts = await app.prisma.shift.findMany({
    where: { hotelId, departmentId, isActive: true },
    select: { id: true, startMinutes: true, endMinutes: true },
  })

  const startedToday: string[] = []
  const startedYesterday: string[] = []
  for (const s of shifts) {
    const overnight = s.endMinutes <= s.startMinutes
    if (!overnight) {
      if (minutes >= s.startMinutes && minutes < s.endMinutes) startedToday.push(s.id)
    } else {
      if (minutes >= s.startMinutes) startedToday.push(s.id)
      if (minutes < s.endMinutes) startedYesterday.push(s.id)
    }
  }
  if (!startedToday.length && !startedYesterday.length) return []

  const assignments = await app.prisma.shiftAssignment.findMany({
    where: {
      hotelId,
      status: 'SCHEDULED',
      OR: [
        { date: today, shiftId: { in: startedToday } },
        { date: yesterday, shiftId: { in: startedYesterday } },
      ],
    },
    select: { userId: true },
  })
  if (!assignments.length) return []
  return app.prisma.user.findMany({
    where: { id: { in: [...new Set(assignments.map((a) => a.userId))] }, hotelId, isActive: true },
    select: { id: true, firstName: true, lastName: true, whatsappPhone: true },
  })
}

/** Telefon numarasını WhatsApp API'sinin beklediği sade biçime çevirir. */
export function cleanPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  let clean = raw.replace(/\D/g, '')
  // "0532…" gibi yerel yazımlar Meta'da geçersizdir
  if (clean.startsWith('00')) clean = clean.slice(2)
  else if (clean.startsWith('0')) clean = '90' + clean.slice(1)
  else if (clean.length === 10 && clean.startsWith('5')) clean = '90' + clean
  return clean.length >= 10 ? clean : null
}

/**
 * Yedek numara: YALNIZCA departmanda vardiyada kimse yoksa devreye girer.
 * Otel başına tutulur (hotels.fallbackOrderPhone).
 */
export async function fallbackPhoneFor(app: FastifyInstance, hotelId: string): Promise<string | null> {
  const hotel = await app.prisma.hotel.findUnique({
    where: { id: hotelId },
    select: { fallbackOrderPhone: true },
  })
  return cleanPhone(hotel?.fallbackOrderPhone)
}

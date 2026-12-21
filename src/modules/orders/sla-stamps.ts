const TOUCHED = ['ACKNOWLEDGED', 'IN_PROGRESS', 'DONE', 'CANCELLED']

/** Talep durumu değişince SLA zaman damgalarını hesaplar. */
export function slaTimestampsFor(
  next: string,
  current: { acknowledgedAt: Date | null; resolvedAt: Date | null },
): { acknowledgedAt?: Date | null; resolvedAt?: Date | null } {
  const now = new Date()
  const patch: { acknowledgedAt?: Date | null; resolvedAt?: Date | null } = {}
  if (TOUCHED.includes(next) && !current.acknowledgedAt) patch.acknowledgedAt = now
  if (next === 'DONE' && !current.resolvedAt) patch.resolvedAt = now
  // Tamamlanmış talep geri açılır ya da işleme alınırsa kapanış damgası kalkar.
  // Eskiden yalnızca OPEN'a dönüşte kalkıyordu; "işlemde"ye alınınca ortalama
  // çözüm süresi ilk kapanışa göre hesaplanıyordu.
  if (next !== 'DONE' && current.resolvedAt) patch.resolvedAt = null
  if (next === 'OPEN') patch.acknowledgedAt = null
  return patch
}

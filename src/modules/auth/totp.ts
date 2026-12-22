import crypto from 'node:crypto'

// Telefon uygulamalarıyla (Google Authenticator, 1Password…) uyumlu tek
// kullanımlık kodlar: RFC 6238, SHA-1, 30 saniye, 6 hane.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const STEP_SECONDS = 30

export function newTotpSecret(): string {
  let bits = ''
  for (const b of crypto.randomBytes(20)) bits += b.toString(2).padStart(8, '0')
  return bits.match(/.{5}/g)!.map((g) => ALPHABET[parseInt(g, 2)]).join('')
}

function decodeBase32(secret: string): Buffer {
  const bits = [...secret].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('')
  return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
}

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = crypto.createHmac('sha1', decodeBase32(secret)).update(counter).digest()
  const offset = mac[19] & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SECONDS)

/** Kod geçerliyse ait olduğu adım; değilse null. Saat farkı için ±1 adım tanınır. */
export function verifyTotp(secret: string, code: string, lastStep: number | null, now = Date.now()): number | null {
  const given = Buffer.from(code.replace(/\s/g, ''))
  if (given.length !== 6) return null
  for (const step of [0, -1, 1].map((d) => currentStep(now) + d)) {
    if (lastStep !== null && step <= lastStep) continue
    if (crypto.timingSafeEqual(Buffer.from(totpAt(secret, step)), given)) return step
  }
  return null
}

export const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex')
const normalizeRecovery = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '')
export const hashRecovery = (code: string) => sha256(normalizeRecovery(code))

export function newRecoveryCodes(): string[] {
  return Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex').replace(/(.{5})/, '$1-'))
}

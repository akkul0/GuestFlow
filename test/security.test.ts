import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { boot, clean, guestMessage, Hotel, makeHotel, shutdown, toGuest, until } from './harness'
import { currentStep, totpAt, verifyTotp } from '../src/modules/auth/totp'
import { assertPasswordStrength } from '../src/common/guards/tenant'
import { forgetSessionState } from '../src/common/guards/auth.guard'
import { runRetention } from '../src/modules/privacy/retention'
import bcrypt from 'bcryptjs'
import { flagKnownPasswords } from '../src/config/known-passwords'
import { aiProvider } from '../src/modules/ai/llm-client'

let app: FastifyInstance
let h: Hotel
beforeAll(async () => { app = await boot() })
afterAll(shutdown)
beforeEach(async () => { await clean(); forgetSessionState(); h = await makeHotel() })

const call = async (method: any, url: string, payload?: any, headers: any = h.admin) => {
  const r = await app.inject({ method, url: `/api/v1${url}`, payload, headers })
  let body: any = r.body
  try { body = r.json() } catch { /* ikili */ }
  return { status: r.statusCode, body, headers: r.headers }
}
const login = (more: object = {}) => call('POST', '/auth/login', { username: 'yonetici', password: 'Parola123!', hotelSlug: 'deneme', ...more }, {})
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const ago = (days: number) => new Date(Date.now() - days * 86400_000)

describe('oturum', () => {
  it('kapatılan, yetkisi değişen ya da şifresi sıfırlanan hesabın jetonu hemen ölür', async () => {
    const u: any = await h.user('AGENT', 'ayse')
    const token = h.token(u)
    const users = `/hotels/${h.hotel.id}/users/${u.id}`
    expect((await call('GET', '/guests', undefined, token)).status).toBe(200)
    await call('PATCH', users, { role: 'MANAGER' })
    expect((await call('GET', '/guests', undefined, token)).status).toBe(401)
    const manager = h.token({ ...u, role: 'MANAGER' })
    expect((await call('GET', '/guests', undefined, manager)).status).toBe(200)
    await call('PATCH', users, { isActive: false })
    expect((await call('GET', '/guests', undefined, manager)).status).toBe(401)
  })
  it('başka otelin kimliğiyle üretilmiş jeton geçmez', async () => {
    const h2 = await makeHotel('ikinci')
    expect((await call('GET', '/guests', undefined, h2.token(h.adminUser as any))).status).toBe(401)
  })
  it('yenileme jetonu düz metin saklanmaz; çalınıp tekrar kullanılırsa bütün oturumlar kapanır', async () => {
    const first = (await login()).body
    expect(await app.prisma.refreshToken.count({ where: { token: first.refreshToken } })).toBe(0)
    const second = (await call('POST', '/auth/refresh', { refreshToken: first.refreshToken }, {})).body
    expect(second.accessToken).toBeTruthy()
    // hemen gelen tekrar yalnızca reddedilir
    expect((await call('POST', '/auth/refresh', { refreshToken: first.refreshToken }, {})).status).toBe(401)
    expect(await app.prisma.refreshToken.count({ where: { revokedAt: null } })).toBe(1)
    await app.prisma.refreshToken.updateMany({ where: { rotatedAt: { not: null } }, data: { rotatedAt: new Date(Date.now() - 120_000) } })
    expect((await call('POST', '/auth/refresh', { refreshToken: first.refreshToken }, {})).status).toBe(401)
    expect((await call('POST', '/auth/refresh', { refreshToken: second.refreshToken }, {})).status).toBe(401)
    expect(await app.prisma.auditLog.count({ where: { action: 'SESSION_REUSE_DETECTED' } })).toBe(1)
  })
  it('aynı anda gelen iki yenilemeden yalnızca biri geçer', async () => {
    const { refreshToken } = (await login()).body
    const r = await Promise.all([1, 2, 3].map(() => call('POST', '/auth/refresh', { refreshToken }, {})))
    expect(r.filter((x) => x.status === 200)).toHaveLength(1)
  })
  it('beş yanlış denemede hesap kilitlenir', async () => {
    for (let i = 0; i < 5; i++) expect((await login({ password: 'yanlis' })).status).toBe(401)
    expect((await login()).status).toBe(401)
  })
  it('herkesin bildiği örnek şifreyi kullanan hesap şifre değiştirmeden devam edemez', async () => {
    await h.user('AGENT', 'ayse', { passwordHash: bcrypt.hashSync('Agent123!', 4) })
    expect(await flagKnownPasswords(app)).toBe(1)
    const { accessToken } = (await login({ username: 'ayse', password: 'Agent123!' })).body
    expect((await call('GET', '/guests', undefined, bearer(accessToken))).body.code).toBe('PASSWORD_CHANGE_REQUIRED')
  })
  it('kolay şifreler reddedilir', () => {
    for (const p of ['kisa', '1234567890', 'aaaaaaaaaaaa', 'Parola123!', 'stayline2026', 'Sifre12345!!', 'mehmet.yilmaz1', 'x'.repeat(80)]) {
      expect(() => assertPasswordStrength(p, ['mehmet'])).toThrow()
    }
    for (const p of ['mavi kaplan 7 deniz', 'Kf93-ptq2-zzm', 'uzunbiryaziyim']) expect(() => assertPasswordStrength(p, ['mehmet'])).not.toThrow()
  })
})

describe('iki adımlı doğrulama', () => {
  it('RFC 6238 örneğiyle aynı kodu üretir', () => {
    // RFC'nin 20 baytlık anahtarı "12345678901234567890", 59. saniye → 94287082
    expect(totpAt('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(59 / 30))).toBe('287082')
    expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '287 082', null, 59_000)).toBe(1)
    expect(verifyTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', '287082', 1, 59_000)).toBeNull()
  })
  it('açılınca girişte kod ister; kod ve yedek kod bir kez geçer', async () => {
    expect((await call('POST', '/auth/2fa/setup', { currentPassword: 'yanlis' })).status).toBe(400)
    const { secret } = (await call('POST', '/auth/2fa/setup', { currentPassword: 'Parola123!' })).body
    expect((await login()).status).toBe(200) // kurulum yarım: henüz istenmez
    expect((await call('POST', '/auth/2fa/enable', { code: '000000' })).status).toBe(400)
    const { recoveryCodes } = (await call('POST', '/auth/2fa/enable', { code: totpAt(secret, currentStep() - 1) })).body
    expect(recoveryCodes).toHaveLength(8)
    const row = await app.prisma.user.findUniqueOrThrow({ where: { id: h.adminUser.id } })
    expect(JSON.stringify(row)).not.toContain(secret)
    expect(JSON.stringify(row)).not.toContain(recoveryCodes[0])

    expect(await login()).toMatchObject({ status: 401, body: { code: 'OTP_REQUIRED' } })
    expect(await login({ otp: '123' })).toMatchObject({ status: 401, body: { code: 'OTP_INVALID' } })
    expect((await login({ password: 'yanlis', otp: totpAt(secret, currentStep()) })).body.code).toBeUndefined()
    const code = totpAt(secret, currentStep())
    expect((await login({ otp: code })).status).toBe(200)
    expect((await login({ otp: code })).status).toBe(401)
    expect((await login({ otp: recoveryCodes[0].toUpperCase() })).status).toBe(200)
    expect((await login({ otp: recoveryCodes[0] })).status).toBe(401)
    expect((await call('GET', '/auth/me')).body.twoFactorEnabled).toBe(true)
    expect((await call('POST', '/auth/2fa/disable', { currentPassword: 'Parola123!', code: recoveryCodes[1] })).status).toBe(200)
    expect((await login()).status).toBe(200)
  })
})

describe('yetki', () => {
  it('şef ve resepsiyon vardiya, rapor ve silme uçlarına giremez', async () => {
    const chief = h.token((await h.user('ORDER_TAKER', 'usta', { departmentId: h.tech.id })) as any)
    const agent = h.token((await h.user('AGENT', 'ayse')) as any)
    const guest = await app.prisma.guest.create({ data: { hotelId: h.hotel.id, firstName: 'A', lastName: 'B' } })
    for (const who of [chief, agent]) {
      expect((await call('POST', '/orders/shifts', { departmentId: h.tech.id, name: 'Gece', startMinutes: 0, endMinutes: 480 }, who)).status).toBe(403)
      expect((await call('POST', '/orders/shift-assignments/copy-week', {}, who)).status).toBe(403)
      expect((await call('GET', '/reports/crm', undefined, who)).status).toBe(403)
      expect((await call('GET', '/reports/mgb', undefined, who)).status).toBe(403)
      expect((await call('DELETE', `/guests/${guest.id}`, undefined, who)).status).toBe(403)
      expect((await call('POST', '/privacy/lookup', { phone: '05321112233' }, who)).status).toBe(403)
    }
    expect((await call('GET', '/dashboard/phone-coverage', undefined, chief)).status).toBe(403)
    expect((await call('GET', '/orders/shifts', undefined, chief)).status).toBe(200)
    expect((await call('GET', '/reports/crm')).status).toBe(200)
  })
  it('şef panoda yalnızca kendi departmanının taleplerini görür', async () => {
    const chief = h.token((await h.user('ORDER_TAKER', 'usta', { departmentId: h.tech.id })) as any)
    await call('POST', '/orders', { requestText: 'Havlu', departmentId: h.hk.id })
    await call('POST', '/orders', { requestText: 'Ampul', departmentId: h.tech.id })
    const { body } = await call('GET', '/dashboard', undefined, chief)
    expect(body.recentOrders.map((o: any) => o.text)).toEqual(['Ampul'])
  })
})

describe('misafirin gönderdiği dosya', () => {
  it.each([
    ['text/html', 'application/octet-stream', 'attachment'],
    ['image/svg+xml', 'application/octet-stream', 'attachment'],
    ['application/xhtml+xml', 'application/octet-stream', 'attachment'],
    ['image/jpeg', 'image/jpeg', 'inline'],
    ['audio/ogg; codecs=opus', 'audio/ogg', 'inline'],
    ['application/pdf', 'application/pdf', 'inline'],
  ])('%s → %s', async (sent, served, disposition) => {
    const c = await app.prisma.conversation.create({ data: { hotelId: h.hotel.id, waContactId: '905321112233' } })
    const m = await app.prisma.message.create({
      data: { hotelId: h.hotel.id, conversationId: c.id, direction: 'INBOUND', contentType: 'DOCUMENT', mediaData: Buffer.from('<script>1</script>').toString('base64'), mediaMimeType: sent },
    })
    const r = await call('GET', `/chat/messages/${m.id}/media`)
    expect(r.headers['content-type']).toBe(served)
    expect(r.headers['content-disposition']).toMatch(new RegExp(`^${disposition}`))
    expect(r.headers['x-content-type-options']).toBe('nosniff')
  })
})

describe('kişisel verinin silinmesi', () => {
  const PHONE = '905321112233'
  async function fill() {
    await guestMessage(h, PHONE, { type: 'text', text: { body: 'Merhaba' } }, 'Ali Veli')
    await until(() => toGuest(PHONE).length)
    await app.inbound.drain()
    await app.prisma.webhookEvent.updateMany({ data: { status: 'PROCESSED' } })
    const g = await app.prisma.guest.create({ data: { hotelId: h.hotel.id, firstName: 'Ali', lastName: 'Veli', phone: `+${PHONE}` } })
    const c = await app.prisma.conversation.findFirstOrThrow({ where: { waContactId: PHONE } })
    const order = (status: any, text: string) => app.prisma.order.create({ data: { hotelId: h.hotel.id, departmentKey: 'X', requestText: text, note: 'Ali Bey', roomNumber: '9', status, guestId: g.id, conversationId: c.id } })
    return { g, open: await order('OPEN', 'Klima bozuk'), done: await order('DONE', 'Ali Bey havlu istedi') }
  }
  it('başvuru: ne olduğunu gösterir, dökümünü verir, hepsini siler; başka otele dokunmaz', async () => {
    const { open, done } = await fill()
    const h2 = await makeHotel('ikinci')
    await app.prisma.conversation.create({ data: { hotelId: h2.hotel.id, waContactId: PHONE } })
    expect((await call('POST', '/privacy/lookup', { phone: '0532 111 22 33' })).body).toMatchObject({ guests: 1, conversations: 1, orders: 2, names: expect.arrayContaining(['Ali Veli']) })
    const dump = (await call('POST', '/privacy/export', { phone: PHONE })).body
    expect(dump.messages.some((m: any) => m.body === 'Merhaba')).toBe(true)

    expect((await call('POST', '/privacy/erase', { phone: PHONE })).body).toMatchObject({ guests: 1, conversations: 1, orders: 2 })
    expect(await app.prisma.guest.count()).toBe(0)
    expect(await app.prisma.message.count()).toBe(0)
    expect(await app.prisma.webhookEvent.count()).toBe(0)
    expect(await app.prisma.conversation.count()).toBe(1)
    expect(await app.prisma.order.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({ requestText: 'Klima bozuk', guestId: null, conversationId: null })
    expect(await app.prisma.order.findUniqueOrThrow({ where: { id: done.id } })).toMatchObject({ requestText: '[Kişisel veri silindi]', note: null, roomNumber: null })
    const log = JSON.stringify(await app.prisma.auditLog.findMany())
    expect(log).toContain('PRIVACY_ERASE')
    expect(log).not.toContain('5321112233')
  })
  it('misafir kartını silmek yazışmayı da siler', async () => {
    const { g } = await fill()
    expect((await call('DELETE', `/guests/${g.id}`)).status).toBe(200)
    expect(await app.prisma.message.count()).toBe(0)
  })
  it('saklama süresi dolanlar silinir, yenilere dokunulmaz', async () => {
    const hotelId = h.hotel.id
    const chat = async (wa: string, last: Date, more: object = {}) => {
      const c = await app.prisma.conversation.create({ data: { hotelId, waContactId: wa, createdAt: last, lastMessageAt: last, ...more } })
      await app.prisma.message.create({ data: { hotelId, conversationId: c.id, direction: 'INBOUND', body: wa, createdAt: last } })
      return c
    }
    await chat('1', ago(400)); await chat('2', ago(300))
    await chat('3', ago(40), { deletedAt: ago(35) }); await chat('4', ago(20), { deletedAt: ago(10) })
    const old = await app.prisma.guest.create({ data: { hotelId, firstName: 'Eski', lastName: 'X', checkOutDate: ago(400) } })
    await app.prisma.guest.create({ data: { hotelId, firstName: 'Yeni', lastName: 'X', checkOutDate: ago(100) } })
    await app.prisma.guest.create({ data: { hotelId, firstName: 'Tarihsiz', lastName: 'X' } })
    const active = await chat('5', ago(2), { guestId: old.id })
    await app.prisma.demoBooking.createMany({ data: [400, 10].map((d) => ({ slotStart: ago(d), name: 'a', company: 'b', email: 'c@d.e', phone: '1', consentAt: ago(d) })) })

    process.env.RETENTION_MONTHS = '0' // bozuk ayar her şeyi silmemeli
    await runRetention(app)
    delete process.env.RETENTION_MONTHS
    expect((await app.prisma.conversation.findMany({ orderBy: { waContactId: 'asc' } })).map((c) => c.waContactId)).toEqual(['2', '4', '5'])
    expect((await app.prisma.guest.findMany({ orderBy: { firstName: 'asc' } })).map((g) => g.firstName)).toEqual(['Tarihsiz', 'Yeni'])
    expect((await app.prisma.conversation.findUniqueOrThrow({ where: { id: active.id } })).guestId).toBeNull()
    expect(await app.prisma.demoBooking.count()).toBe(1)
  })
})

describe('ayarlar', () => {
  it('demo formu tanıtım sitesinden erişebilir, başka siteden erişemez', async () => {
    const from = async (origin: string) => (await app.inject({ method: 'GET', url: '/api/v1/demo/slots', headers: { origin } })).headers['access-control-allow-origin']
    expect(await from('https://stayline.net')).toBe('https://stayline.net')
    expect(await from('https://kotu.example')).toBeUndefined()
  })
  it('yapay zekâ ayarı eksikse yerelde kalır', () => {
    const before = process.env.AI_PROVIDER
    delete process.env.AI_PROVIDER
    expect(aiProvider()).toBe('local')
    process.env.AI_PROVIDER = before
  })
})

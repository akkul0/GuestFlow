import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { boot, clean, Hotel, makeHotel, outside, shutdown, text, toGuest, until } from './harness'
import { localClock } from '../src/common/utils/time'
import { rowToStay } from '../src/modules/pms/pick'
import { parseDate, splitName, statusFromText } from '../src/modules/pms/types'
import { runDuePmsSyncs } from '../src/modules/pms/sync.service'

let app: FastifyInstance
let h: Hotel
beforeAll(async () => { app = await boot() })
afterAll(shutdown)
beforeEach(async () => { await clean(); h = await makeHotel() })

const api = async (method: any, path: string, payload?: any, headers: any = h.admin) => {
  const r = await app.inject({ method, url: `/api/v1/pms${path}`, payload, headers })
  return { status: r.statusCode, body: r.json() }
}
const guests = () => app.prisma.guest.findMany({ include: { room: true }, orderBy: { externalId: 'asc' } })
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

function elektra(inHouse: any[], arrivals: any[] = []) {
  outside.routes.set('POST /elektra/login', ({ body }) => (body.password === 'dogru' ? { success: true, token: 'jwt' } : [401, { message: 'Unauthorized' }]))
  outside.routes.set('GET /elektra/hotel/77/reservation-in-house', ({ headers }) => (headers.authorization === 'Bearer jwt' ? inHouse : [401, {}]))
  outside.routes.set('GET /elektra/hotel/77/reservation-list', ({ url }) => ({ 'reservation-list': url.searchParams.get('reservation-status') === 'Reservation' ? arrivals : [] }))
}
const row = (id: number, room: string, name: string, phone = '', more = {}) => ({
  'reservation-id': id, 'guest-names': name, 'room-no': room, phone, 'check-in': `${iso(0)} 00:00:00.0`, 'check-out': iso(5), 'reservation-status': 'InHouse', nationality: 'DE', ...more,
})
const connect = (values: object = { hotelId: '77', usercode: 'stayline', password: 'dogru' }) => api('PUT', '/', { provider: 'ELEKTRAWEB', values })

describe('alan okuma', () => {
  it('tarih, ad ve durum biçimlerini tanır', () => {
    expect(parseDate('05.07.2026')?.toISOString()).toBe('2026-07-05T00:00:00.000Z')
    expect(parseDate('2026-07-05 13:20:00.0')).toBeTruthy()
    expect(parseDate('saçma')).toBeNull()
    expect(splitName('YILMAZ, AHMET')).toEqual({ firstName: 'AHMET', lastName: 'YILMAZ' })
    expect(splitName('Mrs. Anna Maria Schmidt')).toEqual({ firstName: 'Anna Maria', lastName: 'Schmidt' })
    expect([statusFromText('CheckOut', 'IN_HOUSE'), statusFromText('Due In', 'IN_HOUSE'), statusFromText('İçeride', 'RESERVED')]).toEqual(['CHECKED_OUT', 'RESERVED', 'IN_HOUSE'])
  })
  it('büyük harfli adları düzeltir', () => {
    const n = (name: string, nationality: string) => rowToStay({ id: 1, name, nationality }, 'IN_HOUSE')
    expect(n('YILDIZ, IŞIL', 'TR')).toMatchObject({ firstName: 'Işıl', lastName: 'Yıldız' })
    expect(n('SCHMIDT, HANS-DIETER', 'DE')).toMatchObject({ firstName: 'Hans-Dieter', lastName: 'Schmidt' })
    expect(n('Jan de Vries', 'NL')).toMatchObject({ firstName: 'Jan de', lastName: 'Vries' })
  })
  it('bilinmeyen alan adını eşlemeyle okur', () => {
    const s = rowToStay({ rez: { kod: 9 }, OdaNo: '12', ek: [{ c: '555' }] }, 'IN_HOUSE', { externalId: 'rez.kod', phone: 'ek.0.c' })
    expect(s).toMatchObject({ externalId: '9', roomNumber: '12', phone: '555' })
  })
})

describe('Elektraweb', () => {
  it('dener, eşitler; sırları asla geri vermez', async () => {
    elektra([row(1, '101', 'Schmidt, Hans', '+49 151 23456789'), row(2, '102', 'Ayşe Kaya')], [row(3, '', 'Iwan Petrow', '+79161234567', { nationality: 'RU' })])
    expect((await connect()).status).toBe(200)
    const view = await api('GET', '/')
    expect(JSON.stringify(view.body.connection)).not.toContain('dogru')
    expect(view.body.connection.secretKeys).toEqual(['password'])
    expect((await app.prisma.pmsConnection.findFirstOrThrow()).secrets).toMatch(/^v1:/)

    const t = await api('POST', '/test')
    expect(t.body).toMatchObject({ ok: true, total: 3, inHouse: 2, withPhone: 2, withRoom: 2 })
    expect(JSON.stringify(t.body)).not.toContain('23456789')
    expect(await app.prisma.guest.count()).toBe(0)

    expect((await api('POST', '/sync')).body).toMatchObject({ received: 3, created: 3, withoutPhone: 1 })
    const [a, b, c] = await guests()
    expect(a).toMatchObject({ firstName: 'Hans', lastName: 'Schmidt', phone: '+4915123456789', language: 'de', pmsStatus: 'IN_HOUSE' })
    expect(a.room?.number).toBe('101')
    expect(b.phone).toBeNull()
    expect(c).toMatchObject({ pmsStatus: 'RESERVED', language: 'ru' })
    // Değişiklik yoksa ikinci tur hiçbir şey yazmaz
    expect((await api('POST', '/sync')).body).toMatchObject({ created: 0, updated: 0, checkedOut: 0 })
  })

  it('yanlış parolayı anlaşılır biçimde söyler', async () => {
    elektra([])
    await connect({ hotelId: '77', usercode: 'x', password: 'yanlis' })
    expect((await api('POST', '/test')).body).toEqual({ ok: false, message: 'Elektraweb girişi: kullanıcı bilgileri kabul edilmedi (401)' })
    expect((await api('POST', '/sync')).status).toBe(502)
    expect((await api('GET', '/')).body.connection.lastStatus).toBe('ERROR')
  })

  it('oda değişikliğini ve çıkışı işler, boş listede oteli boşaltmaz', async () => {
    elektra([row(1, '101', 'A B', '+905321110001'), row(2, '102', 'C D', '+905321110002')])
    await connect(); await api('POST', '/sync')
    elektra([row(1, '205', 'A B', '+905321110001')])
    expect((await api('POST', '/sync')).body).toMatchObject({ updated: 1, checkedOut: 1 })
    let g = await guests()
    expect(g[0].room?.number).toBe('205')
    expect(g[1]).toMatchObject({ isActive: false, roomId: null, pmsStatus: 'CHECKED_OUT' })

    elektra([])
    const r = await api('POST', '/sync')
    expect(r.body.checkedOut).toBe(0)
    expect(r.body.warnings[0]).toContain('eksik olabileceği')
    expect((await guests())[0].isActive).toBe(true)
    // Beklenmeyen cevap biçimi hata sayılır, "kimse yok" değil
    outside.routes.set('GET /elektra/hotel/77/reservation-in-house', () => ({ sonuc: 'bakım' }))
    expect((await api('POST', '/sync')).status).toBe(502)
    g = await guests()
    expect(g[0].isActive).toBe(true)
  })

  it('karşılama yalnızca ilk eşitlemeden SONRA giriş yapana gider', async () => {
    await app.prisma.hotel.update({ where: { id: h.hotel.id }, data: { autoWelcomeEnabled: true, welcomeTemplateName: 'hosgeldiniz' } })
    elektra([row(1, '101', 'A B', '+905321110001')])
    await connect(); await api('POST', '/sync')
    expect(outside.sent).toHaveLength(0)
    elektra([row(1, '101', 'A B', '+905321110001'), row(2, '102', 'Cem D', '+905321110002')])
    await api('POST', '/sync'); await api('POST', '/sync')
    expect(outside.sent).toMatchObject([{ to: '905321110002', template: 'hosgeldiniz', vars: ['Cem'] }])
  })

  it('geri gelen misafiri tanır; aynı numaralı iki rezervasyon çakışmaz', async () => {
    const old = await app.prisma.guest.create({ data: { hotelId: h.hotel.id, firstName: 'Ali', lastName: 'Can', phone: '+905321110001', isActive: false, notes: 'fıstık alerjisi', welcomeSentAt: new Date(0) } })
    elektra([row(1, '101', 'Ali Can', '05321110001'), row(2, '102', 'Veli Can', '0532 111 00 01')])
    await connect()
    expect((await api('POST', '/sync')).body).toMatchObject({ created: 1, updated: 1, phoneConflicts: 1 })
    const g = await app.prisma.guest.findUniqueOrThrow({ where: { id: old.id } })
    expect(g).toMatchObject({ isActive: true, notes: 'fıstık alerjisi', externalId: '1', welcomeSentAt: null })
  })

  it('önce yazan misafirin sohbeti PMS kaydına bağlanır, asistan odasını bilir', async () => {
    await text(h, '905321110001', 'merhaba'); await until(() => toGuest('905321110001').length === 1)
    elektra([row(1, '101', 'Ali Can', '+905321110001')])
    await connect(); await api('POST', '/sync')
    outside.understand = () => ({ requests: [{ text: 'havlu', department: 'HOUSEKEEPING', urgency: 'LOW', complaint: false }] })
    await text(h, '905321110001', 'havlu lütfen')
    expect(await until(() => app.prisma.order.findFirst())).toMatchObject({ roomNumber: '101' })
  })

  it('zamanlayıcı süresi gelmeyeni atlar', async () => {
    elektra([row(1, '101', 'A B')])
    await connect(); await runDuePmsSyncs(app)
    const first = (await app.prisma.pmsConnection.findFirstOrThrow()).lastSyncAt!
    await runDuePmsSyncs(app)
    expect((await app.prisma.pmsConnection.findFirstOrThrow()).lastSyncAt).toEqual(first)
  })
})

describe('OPERA Cloud', () => {
  it('sayfaları gezer, telefonu profilden bir kez okur', async () => {
    const res = (n: number) => ({
      reservationIdList: [{ id: String(n), type: 'Reservation' }, { id: `C${n}`, type: 'Confirmation' }],
      roomStay: { arrivalDate: iso(0), departureDate: iso(3), roomId: String(300 + n) },
      reservationGuest: { givenName: 'G' + n, surname: 'S', id: 'p' + n, address: { country: { code: 'GB' } } },
    })
    let logins = 0
    let profiles = 0
    outside.routes.set('POST /oauth/v1/tokens', ({ headers }) => { logins++; return headers['x-app-key'] === 'app' ? { access_token: 't', expires_in: 3600 } : [401, {}] })
    outside.routes.set('GET /rsv/v1/hotels/BLK/reservations', ({ url }) => {
      if (url.searchParams.get('searchType') !== 'InHouse') return { reservations: { reservationInfo: [], hasMore: false } }
      const o = Number(url.searchParams.get('offset'))
      return { reservations: { reservationInfo: [res(o + 1)], hasMore: o < 2 } }
    })
    for (const n of [1, 2, 3]) outside.routes.set(`GET /crm/v1/profiles/p${n}`, () => { profiles++; return { profileDetails: { telephones: { telephoneInfo: [{ telephone: { phoneNumber: '+44770000000' + n, phoneUseType: 'HOME' } }, { telephone: { phoneNumber: '+44771234567' + n, phoneUseType: 'MOBILE' } }] } } } })
    const save = await api('PUT', '/', { provider: 'OPERA', values: { host: outside.url, hotelId: 'BLK', clientId: 'c', clientSecret: 's', appKey: 'app', enterpriseId: 'E' } })
    expect(save.status).toBe(200)
    expect((await api('POST', '/sync')).body).toMatchObject({ created: 3, withoutPhone: 0 })
    expect((await guests()).map((g) => [g.phone, g.room?.number, g.reservationNo, g.language])).toContainEqual(['+447712345672', '302', 'C2', 'en'])
    await api('POST', '/sync')
    expect([logins, profiles]).toEqual([1, 3])
  })
})

describe('PMS bize göndersin', () => {
  it('anahtarla kabul eder, eski anahtar ve oturumsuz istek reddedilir', async () => {
    await api('PUT', '/', { provider: 'PUSH' })
    const { body: { key } } = await api('POST', '/push-key')
    const push = (payload: any, k = key) => api('POST', '/push', payload, { 'x-api-key': k })
    expect((await push({ stays: [] }, 'slp_uydurma_uydurma_uydurma')).status).toBe(401)
    const r = await push({ stays: [{ externalId: 'a', firstName: 'Eva', lastName: 'M', phone: '+4915112345678', roomNumber: '7', checkOut: iso(2), companions: [{ firstName: 'Tom', phone: '+4915187654321' }] }, { firstName: 'kimliksiz' }] })
    expect(r.body).toMatchObject({ created: 1, rejected: [{ index: 1 }] })
    expect(await app.prisma.guestCompanion.count({ where: { phone: '+4915187654321' } })).toBe(1)
    expect((await push({ stays: [{ externalId: 'a', status: 'CHECKED_OUT' }] })).body.checkedOut).toBe(1)
    await api('POST', '/push-key')
    expect((await push({ stays: [] })).status).toBe(401)
  })
})

describe('diğer', () => {
  it('JSON adresinden yol ve başlıkla okur', async () => {
    outside.routes.set('GET /liste', ({ url, headers }) => (headers['x-key'] === 'k' && url.searchParams.get('g') === localClock().date ? { data: { guests: [{ id: 5, name: 'Can Ak', oda: '9' }] } } : [403, {}]))
    await api('PUT', '/', { provider: 'CUSTOM', values: { url: `${outside.url}/liste?g={today}`, headerName: 'x-key', headerValue: 'k', listPath: 'data.guests' } })
    expect((await api('POST', '/sync')).body).toMatchObject({ created: 1 })
  })
  it('iç ağ adresini reddeder', async () => {
    process.env.PMS_ALLOW_PRIVATE = '0'
    try {
      for (const url of ['https://127.0.0.1/x', 'https://192.168.1.1/x', 'https://169.254.169.254/', 'https://[::1]/', 'http://example.com/']) {
        await api('PUT', '/', { provider: 'CUSTOM', values: { url } })
        expect((await api('POST', '/test')).body.ok, url).toBe(false)
      }
    } finally { process.env.PMS_ALLOW_PRIVATE = '1' }
  })
  it('adres değişince eski sır yeni adrese gönderilmez', async () => {
    const save = (url: string, headerValue = '') => api('PUT', '/', { provider: 'CUSTOM', values: { url, headerValue } })
    await save('https://a.example/x', 'gizli')
    expect((await save('https://a.example/y')).body.secretKeys).toEqual(['headerValue'])
    expect((await save('https://b.example/y')).body.secretKeys).toEqual([])
  })
  it('yalnızca otel yöneticisi görebilir', async () => {
    const agent = h.token((await h.user('AGENT', 'ajan')) as any)
    expect((await api('GET', '/', undefined, agent)).status).toBe(403)
  })
})

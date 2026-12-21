import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { boot, clean, guestMessage, Hotel, makeHotel, outside, room, shutdown, text, toGuest, until, webhook } from './harness'

let app: FastifyInstance
let h: Hotel
const G = '905321112233'
beforeAll(async () => { app = await boot() })
afterAll(shutdown)
beforeEach(async () => { await clean(); h = await makeHotel() })

const TOWEL = { text: '2 havlu', department: 'HOUSEKEEPING', urgency: 'MEDIUM', complaint: false }

describe('misafir mesajı', () => {
  it('soruya tek anlama + tek cevap çağrısıyla yanıt verir, talep açmaz', async () => {
    outside.understand = () => ({ language: 'en', turkish: ['Kahvaltı kaçta?'] })
    outside.reply = () => 'Breakfast is 07:00–10:00.'
    expect((await text(h, G, 'What time is breakfast?')).statusCode).toBe(200)
    await until(() => toGuest(G).length)
    expect(toGuest(G)[0].text).toBe('Breakfast is 07:00–10:00.')
    expect(outside.prompts).toHaveLength(2)
    expect(outside.prompts[1].system).toContain('İngilizce yaz')
    expect(outside.prompts[1].system).toContain('yeni bir talep AÇILMADI')
    expect(await app.prisma.order.count()).toBe(0)
    const m = await app.prisma.message.findFirst({ where: { direction: 'INBOUND' } })
    expect(m).toMatchObject({ body: 'Kahvaltı kaçta?', bodyOriginal: 'What time is breakfast?', translatedFrom: 'en' })
  })

  it('art arda yazılan mesajları birlikte ele alır, tek cevap yazar', async () => {
    outside.understand = () => ({ turkish: ['', '', ''] })
    await Promise.all(['Merhaba', 'bir şey soracağım', 'havuz açık mı'].map((t) => text(h, G, t)))
    await until(() => toGuest(G).length)
    await app.inbound.drain()
    expect(toGuest(G)).toHaveLength(1)
  })

  it('aynı WhatsApp mesajı iki kez gelirse bir kez işlenir', async () => {
    const m = { metadata: { phone_number_id: h.hotel.waPhoneNumberId }, contacts: [], messages: [{ from: G, id: 'wamid.ayni', type: 'text', text: { body: 'selam' } }] }
    await webhook(m); await webhook(m)
    await until(() => toGuest(G).length)
    await app.inbound.drain()
    expect(await app.prisma.message.count({ where: { direction: 'INBOUND' } })).toBe(1)
  })

  it('oda bilinmiyorsa talebi bekletir, oda gelince açar ve personele bildirir', async () => {
    outside.understand = (t) => (t.includes('havlu') ? { requests: [TOWEL] } : { roomNumber: '305' })
    await text(h, G, '2 havlu alabilir miyim')
    await until(() => toGuest(G).length)
    expect(outside.prompts.at(-1)!.system).toContain('HENÜZ İLETİLMEDİ')
    expect(await app.prisma.order.count()).toBe(0)

    await text(h, G, '305')
    const order = await until(() => app.prisma.order.findFirst())
    expect(order).toMatchObject({ roomNumber: '305', departmentId: h.hk.id, source: 'WHATSAPP', isRequest: true })
    const staff = await until(() => toGuest('905550000001')[0])
    expect(staff.text).toContain('305')
    expect(staff.buttons).toEqual([`order:ACKNOWLEDGED:${order.id}`, `order:DONE:${order.id}`])
    await until(() => toGuest(G).length === 2)
    expect(outside.prompts.at(-1)!.system).toContain('AZ ÖNCE KAYDEDİLDİ')
  })

  it('oda hiç yazılmazsa talep 10 dakika sonra odasız açılır', async () => {
    outside.understand = () => ({ requests: [TOWEL] })
    await text(h, G, 'havlu')
    await until(() => toGuest(G).length)
    await app.inbound.drain()
    await app.prisma.conversation.updateMany({ data: { pendingSince: new Date(Date.now() - 11 * 60_000) } })
    await app.inbound.sweep()
    const o = await app.prisma.order.findFirstOrThrow()
    expect(o.roomNumber).toBeNull()
    expect(o.note).toContain('+905321112233')
  })

  it('var olmayan oda numarasına talep açmaz', async () => {
    for (let i = 101; i < 125; i++) await room(h, String(i))
    outside.understand = () => ({ requests: [TOWEL], roomNumber: '999' })
    await text(h, G, '999 havlu')
    await until(() => toGuest(G).length)
    expect(outside.prompts.at(-1)!.system).toContain('böyle bir oda YOK')
    expect(await app.prisma.order.count()).toBe(0)
  })

  it('aynı talep 5 dakika içinde ikinci kez açılmaz', async () => {
    outside.understand = () => ({ requests: [TOWEL], roomNumber: '305' })
    await text(h, G, '305 havlu'); await until(() => toGuest(G).length === 1)
    await text(h, G, '305 havlu'); await until(() => toGuest(G).length === 2)
    expect(await app.prisma.order.count()).toBe(1)
  })

  it('misafirin dilini izler ve Türkçeye geri döner', async () => {
    outside.understand = (t) => (t.includes('pool') ? { language: 'en', turkish: ['Havuz?'] } : { language: 'tr' })
    await text(h, G, 'pool?'); await until(() => toGuest(G).length === 1)
    await text(h, G, 'havuz kaça kadar açık acaba?'); await until(() => toGuest(G).length === 2)
    expect(outside.prompts.at(-1)!.system).toContain('Türkçe yaz')
    expect((await app.prisma.conversation.findFirstOrThrow()).language).toBe('tr')
  })

  it('oda yazan herkese misafirin bilgisi gösterilmez; soyadı tutarsa bağlanır', async () => {
    const r = await room(h, '410')
    await app.prisma.guest.create({ data: { hotelId: h.hotel.id, firstName: 'Ayşe', lastName: 'Yıldız', roomId: r.id } })
    outside.understand = () => ({ roomNumber: '410' })
    await text(h, G, '410 numaradayım', 'Birisi'); await until(() => toGuest(G).length === 1)
    expect(outside.prompts.at(-1)!.system).not.toContain('Ayşe')
    await text(h, G, '410, soyadım yıldız', 'Birisi'); await until(() => toGuest(G).length === 2)
    expect(outside.prompts.at(-1)!.system).toContain('Ayşe')
    expect((await app.prisma.guest.findFirstOrThrow()).phone).toBe('+905321112233')
  })

  it('yapay zekâ kapalıyken cevap yazmaz ama talep açılır', async () => {
    await app.prisma.hotel.update({ where: { id: h.hotel.id }, data: { aiEnabled: false } })
    outside.understand = () => ({ requests: [TOWEL] })
    await text(h, G, 'havlu')
    await until(() => app.prisma.order.findFirst())
    await app.inbound.drain()
    expect(toGuest(G)).toHaveLength(0)
  })

  it('model çökerse mesaj kaybolmaz, bakım turunda cevaplanır', async () => {
    outside.llmDown = true
    await text(h, G, 'merhaba')
    await until(() => app.prisma.message.findFirst())
    await app.inbound.drain()
    expect(toGuest(G)).toHaveLength(0)
    outside.llmDown = false
    await app.prisma.message.updateMany({ data: { createdAt: new Date(Date.now() - 100_000) } })
    await app.inbound.sweep(); await app.inbound.drain()
    expect(toGuest(G)).toHaveLength(1)
  })

  it('tepki boş mesaj üretmez; konum okunur', async () => {
    await guestMessage(h, G, { type: 'reaction', reaction: { emoji: '👍', message_id: 'x' } })
    expect(await app.prisma.message.count()).toBe(0)
    await guestMessage(h, G, { type: 'location', location: { latitude: 36.8, longitude: 31.0, name: 'Liman' } })
    const m = await until(() => app.prisma.message.findFirst())
    expect(m.body).toContain('Liman')
  })
})

describe('personel bildirimi', () => {
  it('"Aldım" düğmesi talebi üstlenir, sohbet açılmaz', async () => {
    const staff = await h.user('ORDER_TAKER', 'kat', { departmentId: h.hk.id, whatsappPhone: '0532 999 88 77' })
    const o = await app.prisma.order.create({ data: { hotelId: h.hotel.id, departmentId: h.hk.id, departmentKey: 'HOUSEKEEPING', requestText: 'havlu', urgency: 'MEDIUM' } })
    await guestMessage(h, '905329998877', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `order:ACKNOWLEDGED:${o.id}`, title: 'Aldım' } } })
    const after = await until(() => app.prisma.order.findFirst({ where: { status: 'ACKNOWLEDGED' } }))
    expect(after.handledById).toBe(staff.id)
    expect(after.acknowledgedAt).toBeTruthy()
    expect(await app.prisma.conversation.count()).toBe(0)
  })

  it('personel yazınca sohbet açılmaz; "misafir" yazarsa asistanı deneyebilir', async () => {
    await h.user('MANAGER', 'mudur', { whatsappPhone: '905329998877' })
    await text(h, '905329998877', 'merhaba')
    expect((await until(() => toGuest('905329998877')[0])).text).toContain('"misafir" yazın')
    expect(await app.prisma.conversation.count()).toBe(0)
    outside.reply = () => 'Hoş geldiniz.'
    await text(h, '905329998877', 'Misafir'); await until(() => toGuest('905329998877')[1])
    await text(h, '905329998877', 'havuz açık mı'); const r = await until(() => toGuest('905329998877')[2])
    expect(r.text).toBe('Hoş geldiniz.')
  })
  it('başka otelin talebini düğmeyle değiştiremez', async () => {
    const h2 = await makeHotel('ikinci')
    await h.user('MANAGER', 'mudur', { whatsappPhone: '905329998877' })
    const o = await app.prisma.order.create({ data: { hotelId: h2.hotel.id, departmentKey: 'OTHER', requestText: 'x', urgency: 'LOW' } })
    await guestMessage(h, '905329998877', { type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: `order:DONE:${o.id}`, title: 'x' } } })
    await until(() => toGuest('905329998877').length)
    expect((await app.prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('OPEN')
  })

  it('24 saat penceresi kapalıysa onaylı şablonla tekrar gönderir', async () => {
    await app.prisma.hotel.update({ where: { id: h.hotel.id }, data: { staffTemplateName: 'personel_talep' } })
    outside.understand = () => ({ requests: [TOWEL], roomNumber: '305' })
    await text(h, G, '305 havlu')
    const first = await until(() => toGuest('905550000001')[0])
    // Meta önce kabul eder, sonra "failed" bildirir
    await until(() => app.redis.exists(`staffmsg:${first.id}`))
    await webhook({ metadata: { phone_number_id: h.hotel.waPhoneNumberId }, statuses: [{ id: first.id, status: 'failed', errors: [{ code: 131047, title: 'Re-engagement message' }] }] })
    const second = await until(() => toGuest('905550000001')[1])
    expect(second).toMatchObject({ type: 'template', template: 'personel_talep', vars: ['305', '2 havlu'] })
  })

  it('"iletildi" bildirimi "okundu"yu geri almaz', async () => {
    await text(h, G, 'selam'); const out = await until(() => toGuest(G)[0])
    await app.inbound.drain()
    const st = (status: string) => webhook({ metadata: { phone_number_id: h.hotel.waPhoneNumberId }, statuses: [{ id: out.id, status }] })
    await st('read'); await until(() => app.prisma.message.findFirst({ where: { status: 'READ' } }))
    await st('delivered')
    await new Promise((r) => setTimeout(r, 150))
    expect((await app.prisma.message.findFirstOrThrow({ where: { waMessageId: out.id } })).status).toBe('READ')
  })
})

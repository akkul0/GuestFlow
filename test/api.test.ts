import http from 'node:http'
import { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { boot, clean, Hotel, makeHotel, outside, room, shutdown, toGuest, until } from './harness'
import { localClock } from '../src/common/utils/time'
import { getOnShiftUsers } from '../src/common/utils/on-shift'
import { occupiedRooms } from '../src/modules/reports/reports.routes'

let app: FastifyInstance
let h: Hotel
beforeAll(async () => { app = await boot(); await app.listen({ port: 0, host: '127.0.0.1' }) })
afterAll(shutdown)
beforeEach(async () => { await clean(); h = await makeHotel() })

const call = async (method: any, url: string, payload?: any, headers: any = h.admin) => {
  const r = await app.inject({ method, url: `/api/v1${url}`, payload, headers })
  let body: any = r.body
  try { body = r.json() } catch { /* metin */ }
  return { status: r.statusCode, body }
}

describe('yetki ve kiracı ayrımı', () => {
  it('misafir güncellemesi başka otele taşıyamaz', async () => {
    const h2 = await makeHotel('ikinci')
    const { body: g } = await call('POST', '/guests', { firstName: 'A', lastName: 'B', phone: '05321112233', roomNumber: '12' })
    await call('PUT', `/guests/${g.id}`, { firstName: 'Yeni', hotelId: h2.hotel.id, isActive: false })
    expect(await app.prisma.guest.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ firstName: 'Yeni', hotelId: h.hotel.id, isActive: true, phone: '+905321112233' })
    const other = await room(h2, '55')
    expect((await call('PUT', `/guests/${g.id}`, { roomId: other.id })).status).toBe(404)
    expect((await call('GET', `/guests/${g.id}`, undefined, h2.admin)).status).toBe(404)
  })
  it('kısmi güncelleme dili ve VIP bilgisini ezmez, boşaltılan alanı siler', async () => {
    const { body: g } = await call('POST', '/guests', { firstName: 'A', lastName: 'B', phone: '05321112233', language: 'de', isVip: true, notes: 'x', checkOutDate: '2026-12-30' })
    const { body: u } = await call('PUT', `/guests/${g.id}`, { notes: '' })
    expect(u).toMatchObject({ language: 'de', isVip: true, notes: null, checkOutDate: '2026-12-30T20:59:59.000Z' })
  })
  it('geçersiz tarih reddedilir', async () => {
    expect((await call('POST', '/guests', { firstName: 'A', lastName: 'B', phone: '05321112233', checkInDate: 'dün' })).status).toBe(422)
  })
  it('ayarlarda geçersiz saat dilimi ve e-posta reddedilir, yeni alanlar kaydedilir', async () => {
    const url = `/hotels/${h.hotel.id}/settings`
    expect((await call('PATCH', url, { timezone: 'Mars/Phobos' })).status).toBe(400)
    expect((await call('PATCH', url, { reportEmail: 'yanlis' })).status).toBe(400)
    expect((await call('PATCH', url, { reportEmail: 'a@b.co', slaMinutes: 20, staffTemplateName: 'personel' })).status).toBe(200)
    expect((await call('GET', url)).body).toMatchObject({ reportEmail: 'a@b.co', slaMinutes: 20, staffTemplateName: 'personel' })
  })
})

describe('talepler', () => {
  it('elle açılan talep personele bildirilir; üstlenen kişi görünür', async () => {
    const { status, body: o } = await call('POST', '/orders', { requestText: 'Ampul patlamış', departmentId: h.tech.id, roomNumber: '9' })
    expect(status).toBe(201)
    await until(() => toGuest('905550000001').length)
    const { body } = await call('PATCH', `/orders/${o.id}`, { status: 'ACKNOWLEDGED' })
    expect(body.handledBy).toMatchObject({ id: h.adminUser.id })
    expect((await call('PATCH', `/orders/${o.id}`, { status: 'OPEN' })).body.handledBy).toBeNull()
  })
  it('telefon dökümünden talep açar, iki kez gelirse bir kez işler', async () => {
    await app.prisma.hotel.update({ where: { id: h.hotel.id }, data: { elevenLabsAgentId: 'ajan-1' } })
    outside.understand = () => ({ roomNumber: '412', requests: [{ text: 'Banyoda su yok', department: 'TECHNICAL', urgency: 'HIGH', complaint: true }], complaint: null })
    const payload = { type: 'post_call_transcription', data: { agent_id: 'ajan-1', conversation_id: 'c1', transcript: [{ role: 'user', message: '412, su yok' }] } }
    const hdr = { 'x-voice-secret': 'ses-sirri' }
    expect((await call('POST', '/voice/call-ended', payload, { 'x-voice-secret': 'yanlis' })).status).toBe(401)
    await call('POST', '/voice/call-ended', payload, hdr); await call('POST', '/voice/call-ended', payload, hdr)
    const o = await until(() => app.prisma.order.findFirst())
    expect(o).toMatchObject({ source: 'PHONE', roomNumber: '412', departmentId: h.tech.id, urgency: 'HIGH' })
    await new Promise((r) => setTimeout(r, 200))
    expect(await app.prisma.order.count()).toBe(1)
  })
  it('gece vardiyası otelin kendi saatine göre bulunur', async () => {
    const u = await h.user('ORDER_TAKER', 'gececi', { departmentId: h.tech.id, whatsappPhone: '05321110000' })
    const s = await app.prisma.shift.create({ data: { hotelId: h.hotel.id, departmentId: h.tech.id, name: 'Gece', startMinutes: 23 * 60, endMinutes: 7 * 60 } })
    await app.prisma.shiftAssignment.create({ data: { hotelId: h.hotel.id, departmentId: h.tech.id, shiftId: s.id, userId: u.id, date: new Date('2026-12-21T00:00:00Z') } })
    const on = async (iso: string) => (await getOnShiftUsers(app, h.hotel.id, h.tech.id, new Date(iso))).length
    expect(await on('2026-12-21T23:30:00Z')).toBe(1) // 22 Aralık 02:30 İstanbul
    expect(await on('2026-12-22T05:00:00Z')).toBe(0) // 08:00 İstanbul
  })
})

describe('rapor ve canlı akış', () => {
  it('günlük rapor İstanbul gününe yazılır, iki misafirli oda bir sayılır', async () => {
    await call('GET', '/reports/daily/today')
    expect((await app.prisma.dailyReport.findFirstOrThrow()).date.toISOString().slice(0, 10)).toBe(localClock().date)
    expect(occupiedRooms([{ id: '1', roomId: 'r', phone: null }, { id: '2', roomId: 'r', phone: '+905321112233' }, { id: '3', roomId: null, phone: null }])).toEqual({ checkinRooms: 2, phoneRooms: 1, noPhoneRooms: 1 })
  })
  it('canlı akış yalnızca kendi otelinin olayını taşır', async () => {
    const h2 = await makeHotel('ikinci')
    const port = (app.server.address() as AddressInfo).port
    let got = ''
    const req = http.get({ port, host: '127.0.0.1', path: '/api/v1/events', headers: h.admin }, (res) => res.on('data', (d) => (got += d)))
    await until(() => got.includes('retry'))
    await call('POST', '/orders', { requestText: 'gizli', departmentId: h2.tech.id }, h2.admin)
    const { body } = await call('POST', '/orders', { requestText: 'Ampul', departmentId: h.tech.id })
    await until(() => got.includes(body.id))
    expect(got.match(/data:/g)).toHaveLength(1)
    expect(got).not.toContain('Ampul')
    req.destroy()
    expect((await call('GET', '/events', undefined, {})).status).toBe(401)
  })
  it('sağlık ucu veritabanını gerçekten yoklar', async () => {
    const r = await app.inject('/health')
    expect(r.json()).toMatchObject({ status: 'ok', database: true, redis: true })
  })
  it('her okuma ucu 500 vermeden çalışır', async () => {
    await call('POST', '/guests', { firstName: 'A', lastName: 'B', phone: '05321112233', roomNumber: '12' })
    for (const u of ['/dashboard', '/dashboard/phone-coverage', '/dashboard/interaction-summary', '/reports/daily', '/reports/comparison', '/reports/mgb?period=7d', '/guests', '/chat/conversations', '/chat/unmatched', '/orders', '/orders/departments', '/orders/shifts', `/hotels/${h.hotel.id}/users`, '/knowledge', '/pms', '/auth/me']) {
      const r = await call('GET', u)
      expect([200, 404], `${u} → ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`).toContain(r.status)
    }
  })
})

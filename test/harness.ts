import crypto from 'node:crypto'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import bcrypt from 'bcryptjs'

// Meta, Ollama ve PMS yerine geçen küçük sunucu. Uygulama gerçek HTTP ile
// bunlara gider; hiçbir modülün içi taklit edilmez.

export interface Sent { to: string; type: string; text: string; template?: string; vars?: string[]; buttons?: string[]; id: string }

export class Outside {
  server!: http.Server
  url = ''
  sent: Sent[] = []
  prompts: { system: string; messages: any[]; schema: boolean }[] = []
  understand: (text: string) => any = () => ({})
  reply: (system: string, last: string) => string = () => 'Tamam.'
  llmDown = false
  sendError: ((to: string, type: string) => { code: number; message: string } | null) | null = null
  routes = new Map<string, (req: { url: URL; headers: http.IncomingHttpHeaders; body: any }) => any>()
  private n = 0

  async start() {
    this.server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const text = Buffer.concat(chunks).toString()
      let body: any = text
      try { body = JSON.parse(text) } catch { /* form */ }
      const url = new URL(req.url!, this.url)
      const [status, json] = await this.answer(req.method!, url, req.headers, body)
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json))
    })
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    process.env.WA_GRAPH_URL = this.url
    process.env.LOCAL_LLM_URL = this.url
    process.env.PMS_ELEKTRA_URL = `${this.url}/elektra`
  }
  stop() { this.server.closeAllConnections(); return new Promise((r) => this.server.close(r)) }
  reset() {
    this.sent = []; this.prompts = []; this.routes.clear(); this.understand = () => ({}); this.reply = () => 'Tamam.'
    this.llmDown = false; this.sendError = null
  }

  private async answer(method: string, url: URL, headers: http.IncomingHttpHeaders, body: any): Promise<[number, any]> {
    const custom = this.routes.get(`${method} ${url.pathname}`)
    if (custom) {
      const r = await custom({ url, headers, body })
      return Array.isArray(r) && typeof r[0] === 'number' ? (r as [number, any]) : [200, r]
    }
    if (url.pathname === '/api/chat') {
      if (this.llmDown) return [500, { error: 'model yok' }]
      const system = body.messages[0].content as string
      const last = body.messages.at(-1).content as string
      this.prompts.push({ system, messages: body.messages.slice(1), schema: Boolean(body.format) })
      const content = body.format
        ? JSON.stringify({
            language: 'tr', turkish: [], requests: [], complaint: null, roomNumber: null, wantsHuman: false, place: 'none', placeName: null,
            ...this.understand(last.split('YENİ MESAJLAR:\n').at(-1)!),
          })
        : this.reply(system, last)
      return [200, { message: { content } }]
    }
    if (url.pathname.endsWith('/messages') && method === 'POST') {
      const err = this.sendError?.(body.to, body.type)
      if (err) return [400, { error: err }]
      const id = `wamid.out.${++this.n}`
      this.sent.push({
        id, to: body.to, type: body.type, text: body.text?.body ?? body.interactive?.body?.text ?? '',
        template: body.template?.name, vars: body.template?.components?.[0]?.parameters?.map((p: any) => p.text),
        buttons: body.interactive?.action?.buttons?.map((b: any) => b.reply.id),
      })
      return [200, { messages: [{ id }] }]
    }
    return [404, { error: { message: `yok: ${method} ${url.pathname}` } }]
  }
}

export const outside = new Outside()
let app: FastifyInstance

export async function boot(): Promise<FastifyInstance> {
  await outside.start()
  const { buildApp } = await import('../src/app')
  app = await buildApp()
  await app.ready()
  return app
}

export async function shutdown() {
  await app?.close()
  await outside.stop()
}

export async function clean() {
  await app.inbound.drain()
  const rows: { tablename: string }[] = await app.prisma.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`
  await app.prisma.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(',')} CASCADE`)
  await app.redis.flushdb()
  outside.reset()
}

let phoneId = 1000
export async function makeHotel(slug = 'deneme', extra: Record<string, unknown> = {}) {
  const hotel = await app.prisma.hotel.create({
    data: {
      name: `Otel ${slug}`, slug, aiEnabled: true, waPhoneNumberId: String(++phoneId), waAccessToken: 'tok', waStatus: 'CONNECTED' as any,
      fallbackOrderPhone: '+905550000001', ...extra,
    } as any,
  })
  const dept = async (key: string, name: string) => app.prisma.department.create({ data: { hotelId: hotel.id, key, name } })
  const [hk, tech, fo] = [await dept('HOUSEKEEPING', 'Kat Hizmetleri'), await dept('TECHNICAL', 'Teknik Servis'), await dept('FRONT_DESK', 'Ön Büro')]
  const user = (role: string, name: string, more: object = {}) =>
    app.prisma.user.create({ data: { hotelId: hotel.id, email: `${name}@${slug}.test`, username: name, passwordHash: bcrypt.hashSync('Parola123!', 4), firstName: name, lastName: 'T', role: role as any, ...more } as any })
  const adminUser = await user('HOTEL_ADMIN', 'yonetici')
  const token = (u: { id: string; role: string; departmentId?: string | null }) =>
    ({ authorization: `Bearer ${app.jwt.sign({ sub: u.id, hotelId: hotel.id, role: u.role, departmentId: u.departmentId ?? null })}` })
  return { hotel, hk, tech, fo, user, token, admin: token(adminUser as any), adminUser }
}
export type Hotel = Awaited<ReturnType<typeof makeHotel>>

export const room = (h: Hotel, number: string) => app.prisma.room.create({ data: { hotelId: h.hotel.id, number } })

let wamid = 0
export async function webhook(value: object) {
  const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value }] }] })
  const sig = 'sha256=' + crypto.createHmac('sha256', process.env.META_APP_SECRET!).update(payload).digest('hex')
  return app.inject({ method: 'POST', url: '/api/v1/whatsapp/webhook', payload, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig } })
}
export const guestMessage = (h: Hotel, from: string, message: object, name = 'Misafir') =>
  webhook({ metadata: { phone_number_id: h.hotel.waPhoneNumberId }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ from, id: `wamid.in.${++wamid}`, timestamp: '1', ...message }] })
export const text = (h: Hotel, from: string, body: string, name?: string) => guestMessage(h, from, { type: 'text', text: { body } }, name)

export async function until<T>(f: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 6000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v
    if (Date.now() > end) throw new Error('beklenen olmadı')
    await new Promise((r) => setTimeout(r, 25))
  }
}
export const toGuest = (from: string) => outside.sent.filter((s) => s.to === from)

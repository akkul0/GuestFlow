import { EventEmitter } from 'node:events'
import { FastifyInstance } from 'fastify'
import { authenticate, departmentScopeOf, JwtPayload } from '../../common/guards/auth.guard'

// ─────────────────────────────────────────────────────────────
// CANLI GÜNCELLEME (Server-Sent Events)
// Panel eskiden birkaç saniyede bir her listeyi yeniden soruyordu. Artık
// sunucu "şu değişti" der, panel yalnızca o listeyi yeniler. Olayda misafir
// mesajı ya da kişisel veri TAŞINMAZ; yalnızca tür ve kimlik.
// ─────────────────────────────────────────────────────────────

export type LiveEvent =
  | { type: 'conversation'; id: string; reason: 'inbound' | 'outbound' | 'updated' }
  | { type: 'typing'; id: string; on: boolean }
  | { type: 'order'; id: string; reason: 'created' | 'updated' | 'escalated'; departmentId: string | null }
  | { type: 'guest'; reason: 'sync' }

const bus = new EventEmitter()
bus.setMaxListeners(0)

export function publish(hotelId: string, event: LiveEvent): void {
  bus.emit(hotelId, event)
}

export async function realtimeRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: authenticate, schema: { tags: ['Realtime'], summary: 'Live update stream (SSE)' } }, (request, reply) => {
    const user = request.user as JwtPayload
    const scope = departmentScopeOf(user)

    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write('retry: 3000\n\n')

    const onEvent = (event: LiveEvent) => {
      // Departman şefi yalnızca kendi departmanının talep olaylarını alır
      if (scope && event.type === 'order' && event.departmentId !== scope) return
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25_000)
    // Oturum süresi dolunca bağlantı da kapanır; panel yeni oturumla bağlanır
    const ttl = setTimeout(() => reply.raw.end(), Math.max(1000, user.exp * 1000 - Date.now()))
    const close = () => {
      clearInterval(ping)
      clearTimeout(ttl)
      bus.off(user.hotelId, onEvent)
    }
    bus.on(user.hotelId, onEvent)
    request.raw.on('close', close)
  })
}

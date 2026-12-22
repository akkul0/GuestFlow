import { FastifyInstance } from 'fastify'
import { authenticate, departmentScopeOf, requireGuestComms } from '../../common/guards/auth.guard'
import dayjs from 'dayjs'
import { occupiedRooms } from '../reports/reports.routes'

export async function dashboardRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  // GET /dashboard
  // Main dashboard: room stats + message stats + charts
  app.get<{ Querystring: { from?: string; to?: string } }>('/', {
    schema: { tags: ['Dashboard'], summary: 'Main dashboard statistics' },
    handler: async (request, reply) => {
      const { hotelId } = request.user
      const from = request.query.from ? dayjs(request.query.from) : dayjs().startOf('day')
      const to = request.query.to ? dayjs(request.query.to).endOf('day') : dayjs().endOf('day')

      const todayStart = dayjs().startOf('day').toDate()
      const [
        roomStats,
        messageStats,
        failureReasons,
        unmatchedCount,
        departmentBreakdown,
        recentOrders,
        openRequests,
        todayComplaints,
        openOrders,
        today,
      ] = await Promise.all([
          getRoomStats(app, hotelId),
          getMessageStats(app, hotelId, from.toDate(), to.toDate()),
          getFailureReasons(app, hotelId, from.toDate(), to.toDate()),
          getUnmatchedCount(app, hotelId),
          getDepartmentBreakdown(app, hotelId),
          getRecentOrders(app, hotelId, departmentScopeOf(request.user)),
          app.prisma.order.count({ where: { hotelId, isRequest: true, deletedAt: null, status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] } } }),
          app.prisma.order.count({ where: { hotelId, isComplaint: true, createdAt: { gte: todayStart } } }),
          getOpenOrders(app, hotelId, departmentScopeOf(request.user)),
          getToday(app, hotelId, todayStart),
        ])

      return reply.send({
        period: { from: from.toISOString(), to: to.toISOString() },
        rooms: roomStats,
        messages: messageStats,
        failureReasons,
        unmatchedGuests: unmatchedCount,
        departmentBreakdown,
        recentOrders,
        openRequests,
        todayComplaints,
        openOrders,
        today,
      })
    },
  })

  // GET /dashboard/phone-coverage
  app.get('/phone-coverage', {
    preHandler: requireGuestComms, // misafir adı ve telefonu döner
    schema: { tags: ['Dashboard'], summary: 'Room phone coverage details' },
    handler: async (request, reply) => {
      const guests = await app.prisma.guest.findMany({
        where: {
          hotelId: request.user.hotelId,
          isActive: true,
          checkInDate: { lte: new Date() },
          checkOutDate: { gte: new Date() },
        },
        select: { id: true, firstName: true, lastName: true, phone: true, room: { select: { number: true } } },
        orderBy: { room: { number: 'asc' } },
      })

      const withPhone = guests.filter((g) => g.phone && g.phone.length > 5)
      const withoutPhone = guests.filter((g) => !g.phone || g.phone.length <= 5)

      return reply.send({
        total: guests.length,
        withPhone: withPhone.length,
        withoutPhone: withoutPhone.length,
        coveragePercent: guests.length ? Math.round((withPhone.length / guests.length) * 100 * 10) / 10 : 0,
        withoutPhoneList: withoutPhone,
      })
    },
  })

  // GET /dashboard/interaction-summary
  app.get<{ Querystring: { from?: string; to?: string } }>('/interaction-summary', {
    schema: { tags: ['Dashboard'], summary: 'Message interaction summary' },
    handler: async (request, reply) => {
      const from = request.query.from ? new Date(request.query.from) : dayjs().startOf('day').toDate()
      const to = request.query.to ? new Date(request.query.to) : dayjs().endOf('day').toDate()

      const [received, queries] = await Promise.all([
        app.prisma.message.count({
          where: { hotelId: request.user.hotelId, direction: 'INBOUND', createdAt: { gte: from, lte: to } },
        }),
        app.prisma.message.count({
          where: {
            hotelId: request.user.hotelId,
            direction: 'INBOUND',
            createdAt: { gte: from, lte: to },
            body: { contains: '?' },
          },
        }),
      ])

      return reply.send({
        received,
        queries,
        queryRate: received ? Math.round((queries / received) * 100 * 10) / 10 : 0,
      })
    },
  })
}

async function getRoomStats(app: FastifyInstance, hotelId: string) {
  const now = new Date()

  const [totalRooms, checkinGuests] = await Promise.all([
    app.prisma.room.count({ where: { hotelId, isActive: true } }),
    app.prisma.guest.findMany({
      where: { hotelId, isActive: true, checkInDate: { lte: now }, checkOutDate: { gte: now } },
      select: { id: true, phone: true, roomId: true },
    }),
  ])

  const { checkinRooms, phoneRooms, noPhoneRooms } = occupiedRooms(checkinGuests)

  // Rooms reached = had at least one inbound message today
  const reachedToday = await app.prisma.conversation.count({
    where: {
      hotelId,
      messages: { some: { direction: 'INBOUND', createdAt: { gte: dayjs().startOf('day').toDate() } } },
    },
  })

  const reachedRooms = Math.min(reachedToday, checkinRooms)
  const unreachedRooms = Math.max(checkinRooms - reachedRooms, 0)
  const reachRate = checkinRooms ? Math.round((reachedRooms / checkinRooms) * 100 * 10) / 10 : 0

  return { totalRooms, checkinRooms, phoneRooms, noPhoneRooms, reachedRooms, unreachedRooms, reachRate }
}

async function getMessageStats(app: FastifyInstance, hotelId: string, from: Date, to: Date) {
  const [sent, delivered, failed, received, aiGenerated] = await Promise.all([
    app.prisma.message.count({ where: { hotelId, direction: 'OUTBOUND', createdAt: { gte: from, lte: to } } }),
    app.prisma.message.count({ where: { hotelId, direction: 'OUTBOUND', status: { in: ['DELIVERED', 'READ'] }, createdAt: { gte: from, lte: to } } }),
    app.prisma.message.count({ where: { hotelId, direction: 'OUTBOUND', status: 'FAILED', createdAt: { gte: from, lte: to } } }),
    app.prisma.message.count({ where: { hotelId, direction: 'INBOUND', createdAt: { gte: from, lte: to } } }),
    app.prisma.message.count({ where: { hotelId, isAiGenerated: true, createdAt: { gte: from, lte: to } } }),
  ])

  return { sent, delivered, failed, received, aiGenerated, deliveryRate: sent ? Math.round((delivered / sent) * 100 * 10) / 10 : 0 }
}


async function getFailureReasons(app: FastifyInstance, hotelId: string, from: Date, to: Date) {
  const failures = await app.prisma.message.groupBy({
    by: ['errorMessage'],
    where: { hotelId, status: 'FAILED', errorMessage: { not: null }, createdAt: { gte: from, lte: to } },
    _count: { id: true },
    orderBy: { _count: { id: 'desc' } },
    take: 5,
  })

  const total = failures.reduce((s, f) => s + f._count.id, 0)
  return failures.map((f) => ({
    reason: f.errorMessage,
    count: f._count.id,
    percent: total ? Math.round((f._count.id / total) * 100 * 10) / 10 : 0,
  }))
}


// Departman dağılımı: hangi departmana kaç talep/şikayet (tüm zamanlar, son 30 gün)
async function getDepartmentBreakdown(app: FastifyInstance, hotelId: string) {
  const since = dayjs().subtract(30, 'day').toDate()
  const orders = await app.prisma.order.findMany({
    where: { hotelId, createdAt: { gte: since } },
    select: { departmentKey: true, department: { select: { name: true } } },
  })
  const map = new Map<string, { label: string; count: number }>()
  for (const o of orders) {
    const key = o.departmentKey || 'OTHER'
    const label = o.department?.name || key
    const cur = map.get(key) ?? { label, count: 0 }
    cur.count++
    map.set(key, cur)
  }
  return [...map.entries()]
    .map(([key, v]) => ({ key, label: v.label, count: v.count }))
    .sort((a, b) => b.count - a.count)
}

// Son talepler (salt okunur): en son 8 talep/şikayet
async function getRecentOrders(app: FastifyInstance, hotelId: string, scope: string | null) {
  const orders = await app.prisma.order.findMany({
    where: { hotelId, deletedAt: null, ...(scope && { departmentId: scope }) },
    orderBy: { createdAt: 'desc' },
    take: 8,
    select: {
      id: true,
      roomNumber: true,
      requestText: true,
      urgency: true,
      isComplaint: true,
      isRequest: true,
      createdAt: true,
      department: { select: { name: true } },
      departmentKey: true,
    },
  })
  return orders.map((o) => ({
    id: o.id,
    room: o.roomNumber ?? '—',
    text: o.requestText,
    urgency: o.urgency,
    isComplaint: o.isComplaint,
    isRequest: o.isRequest,
    department: o.department?.name ?? o.departmentKey ?? 'OTHER',
    createdAt: o.createdAt,
  }))
}

async function getUnmatchedCount(app: FastifyInstance, hotelId: string) {
  return app.prisma.conversation.count({
    where: { hotelId, guestId: null, deletedAt: null, status: { not: 'ARCHIVED' } },
  })
}

/** En uzun bekleyenden başlayarak açık talepler: ekranın "sırada" listesi. */
async function getOpenOrders(app: FastifyInstance, hotelId: string, scope: string | null) {
  return app.prisma.order.findMany({
    where: {
      hotelId, isRequest: true, deletedAt: null, status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
      ...(scope && { departmentId: scope }),
    },
    orderBy: { createdAt: 'asc' },
    take: 50,
    select: {
      id: true, roomNumber: true, requestText: true, urgency: true, status: true, isComplaint: true, createdAt: true, escalatedAt: true,
      department: { select: { id: true, name: true } },
      handledBy: { select: { firstName: true, lastName: true } },
    },
  })
}

async function getToday(app: FastifyInstance, hotelId: string, start: Date) {
  const day = new Date(`${dayjs().format('YYYY-MM-DD')}T00:00:00Z`)
  const within = { gte: day, lt: new Date(day.getTime() + 24 * 3600_000) }
  const [arrivals, departures, resolved, hotel] = await Promise.all([
    app.prisma.guest.count({ where: { hotelId, checkInDate: within } }),
    app.prisma.guest.count({ where: { hotelId, checkOutDate: within } }),
    app.prisma.order.findMany({
      where: { hotelId, isRequest: true, status: 'DONE', deletedAt: null, resolvedAt: { gte: start } },
      select: { createdAt: true, resolvedAt: true },
    }),
    app.prisma.hotel.findUnique({ where: { id: hotelId }, select: { slaMinutes: true } }),
  ])
  const times = resolved.map((o) => (o.resolvedAt!.getTime() - o.createdAt.getTime()) / 60_000).sort((a, b) => a - b)
  return {
    arrivals, departures, resolved: resolved.length,
    // Ortanca: gece unutulup sabah kapatılan tek talep ortalamayı bozmasın
    medianResolveMinutes: times.length ? Math.round(times[Math.floor(times.length / 2)]) : null,
    slaMinutes: hotel?.slaMinutes ?? 15,
  }
}

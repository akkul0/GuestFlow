import { FastifyInstance } from 'fastify'
import { AuthService, LoginInput } from './auth.service'
import { authenticate, requireRole } from '../../common/guards/auth.guard'
import { audit } from '../../common/guards/tenant'
import { RefreshTokenBody, ChangePasswordBody } from './auth.schema'

// Giriş uçlarına özel, genel sınırdan çok daha sıkı istek sınırı (IP başına).
// Asıl koruma hesap kilidi (auth.service); bu katman tek bir kaynaktan gelen
// toplu denemeleri yavaşlatır. Panel, kullanıcının gerçek IP'sini
// X-Forwarded-For ile iletmezse bütün panel girişleri aynı sınırı paylaşır;
// bu yüzden değer bilerek cömert tutuldu.
const LOGIN_RATE_LIMIT = { max: 30, timeWindow: 60_000 }
const PLATFORM_LOGIN_RATE_LIMIT = { max: 10, timeWindow: 60_000 }

// Mevcut şifreyi soran uçlar: açık kalmış bir oturumdan şifre denenemesin
const PASSWORD_CHECK_RATE_LIMIT = { max: 10, timeWindow: 15 * 60_000 }

const objectBody = (fields: Record<string, number>) => ({
  type: 'object',
  required: Object.keys(fields),
  properties: Object.fromEntries(Object.entries(fields).map(([k, maxLength]) => [k, { type: 'string', minLength: 1, maxLength }])),
})

export async function authRoutes(app: FastifyInstance) {
  const authService = new AuthService(app)

  // POST /auth/login — otel girişi (admin.stayline.net/<kısa-ad>)
  app.post<{ Body: LoginInput }>('/login', {
    config: { rateLimit: LOGIN_RATE_LIMIT },
    schema: {
      tags: ['Auth'],
      summary: 'Login with username/password (hotelSlug or hotelId)',
      body: {
        type: 'object',
        required: ['username', 'password'],
        anyOf: [{ required: ['hotelSlug'] }, { required: ['hotelId'] }],
        properties: {
          username: { type: 'string', minLength: 1, maxLength: 200 },
          password: { type: 'string', minLength: 1, maxLength: 200 },
          otp: { type: 'string', maxLength: 20 },
          hotelId: { type: 'string' },
          hotelSlug: { type: 'string', maxLength: 60 },
        },
      },
    },
    handler: async (request, reply) => {
      const result = await authService.login(request.body)
      return reply.send(result)
    },
  })

  // POST /auth/platform-login — platform yöneticisi girişi (admin.stayline.net)
  app.post<{ Body: { email: string; password: string; otp?: string } }>('/platform-login', {
    config: { rateLimit: PLATFORM_LOGIN_RATE_LIMIT },
    schema: {
      tags: ['Auth'],
      summary: 'Platform admin login with e-mail (SUPER_ADMIN only)',
      body: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', minLength: 3, maxLength: 200 },
          password: { type: 'string', minLength: 1, maxLength: 200 },
          otp: { type: 'string', maxLength: 20 },
        },
      },
    },
    handler: async (request, reply) => {
      const result = await authService.platformLogin(request.body.email, request.body.password, request.body.otp)
      return reply.send(result)
    },
  })

  // POST /auth/switch-hotel — platform yöneticisi başka bir otelin paneline geçer
  app.post<{ Body: { hotelId: string } }>('/switch-hotel', {
    schema: {
      tags: ['Auth'],
      summary: 'Switch active hotel (SUPER_ADMIN only)',
      body: {
        type: 'object',
        required: ['hotelId'],
        properties: { hotelId: { type: 'string', minLength: 1 } },
      },
    },
    preHandler: requireRole('SUPER_ADMIN'),
    handler: async (request, reply) => {
      const result = await authService.switchHotel(request.user.sub, request.body.hotelId)
      // Kim, hangi otele, ne zaman geçti — otel sahibine hesap verebilmek için
      await audit(app, request, {
        hotelId: request.body.hotelId,
        action: 'PLATFORM_HOTEL_SWITCH',
        entity: 'Hotel',
        entityId: request.body.hotelId,
        oldValue: { fromHotelId: request.user.hotelId },
      })
      return reply.send(result)
    },
  })

  app.post<{ Body: RefreshTokenBody }>('/refresh', {
    schema: {
      tags: ['Auth'],
      summary: 'Refresh access token',
      body: {
        type: 'object',
        required: ['refreshToken'],
        properties: {
          refreshToken: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    handler: async (request, reply) => {
      const result = await authService.refreshToken(request.body.refreshToken)
      return reply.send(result)
    },
  })

  app.post('/logout', {
    schema: { tags: ['Auth'], summary: 'Logout and revoke refresh token' },
    preHandler: authenticate,
    handler: async (request, reply) => {
      await authService.logout(request.user.sub)
      return reply.send({ message: 'Logged out successfully' })
    },
  })

  app.get('/me', {
    schema: { tags: ['Auth'], summary: 'Get current user info' },
    preHandler: authenticate,
    handler: async (request, reply) => {
      const user = await authService.getMe(request.user.sub, request.user.hotelId)
      return reply.send(user)
    },
  })

  // PATCH /auth/profile — kendi adını/soyadını değiştir
  app.patch<{ Body: { firstName?: string; lastName?: string } }>('/profile', {
    schema: {
      tags: ['Auth'],
      summary: 'Update own profile',
      body: {
        type: 'object',
        properties: {
          firstName: { type: 'string', minLength: 1, maxLength: 100 },
          lastName: { type: 'string', minLength: 1, maxLength: 100 },
        },
      },
    },
    preHandler: authenticate,
    handler: async (request, reply) => {
      const result = await authService.updateProfile(request.user.sub, request.body)
      return reply.send(result)
    },
  })

  // PATCH /auth/email — kendi e-postanı değiştir (mevcut şifreyle)
  app.patch<{ Body: { email: string; currentPassword: string } }>('/email', {
    config: { rateLimit: PASSWORD_CHECK_RATE_LIMIT },
    schema: {
      tags: ['Auth'],
      summary: 'Change own e-mail (requires current password)',
      body: {
        type: 'object',
        required: ['email', 'currentPassword'],
        properties: {
          email: { type: 'string', minLength: 3, maxLength: 200 },
          currentPassword: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    preHandler: authenticate,
    handler: async (request, reply) => {
      const result = await authService.changeEmail(request.user.sub, request.body.email, request.body.currentPassword)
      await audit(app, request, {
        hotelId: request.user.hotelId,
        action: 'USER_EMAIL_CHANGED',
        entity: 'User',
        entityId: request.user.sub,
        newValue: { platformLogin: result.wasPlatformLogin },
      })
      return reply.send({ email: result.email })
    },
  })

  // ── İki adımlı doğrulama (herkes kendi hesabı için) ─────────
  app.post<{ Body: { currentPassword: string } }>('/2fa/setup', {
    config: { rateLimit: PASSWORD_CHECK_RATE_LIMIT },
    schema: { tags: ['Auth'], summary: 'Start two-factor setup', body: objectBody({ currentPassword: 200 }) },
    preHandler: authenticate,
    handler: async (request, reply) => reply.header('Cache-Control', 'no-store').send(await authService.setupTwoFactor(request.user.sub, request.body.currentPassword)),
  })

  app.post<{ Body: { code: string } }>('/2fa/enable', {
    config: { rateLimit: PASSWORD_CHECK_RATE_LIMIT },
    schema: { tags: ['Auth'], summary: 'Confirm the code and turn two-factor on', body: objectBody({ code: 20 }) },
    preHandler: authenticate,
    handler: async (request, reply) => {
      const result = await authService.enableTwoFactor(request.user.sub, request.body.code)
      await audit(app, request, { hotelId: request.user.hotelId, action: 'USER_2FA_ENABLED', entity: 'User', entityId: request.user.sub })
      return reply.header('Cache-Control', 'no-store').send(result)
    },
  })

  app.post<{ Body: { currentPassword: string; code: string } }>('/2fa/disable', {
    config: { rateLimit: PASSWORD_CHECK_RATE_LIMIT },
    schema: { tags: ['Auth'], summary: 'Turn two-factor off', body: objectBody({ currentPassword: 200, code: 20 }) },
    preHandler: authenticate,
    handler: async (request, reply) => {
      await authService.disableTwoFactor(request.user.sub, request.body.currentPassword, request.body.code)
      await audit(app, request, { hotelId: request.user.hotelId, action: 'USER_2FA_DISABLED', entity: 'User', entityId: request.user.sub })
      return reply.send({ enabled: false })
    },
  })

  app.patch<{ Body: ChangePasswordBody }>('/change-password', {
    config: { rateLimit: PASSWORD_CHECK_RATE_LIMIT },
    schema: {
      tags: ['Auth'],
      summary: 'Change current user password',
      body: {
        type: 'object',
        required: ['currentPassword', 'newPassword'],
        properties: {
          currentPassword: { type: 'string', minLength: 1, maxLength: 200 },
          newPassword: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    preHandler: authenticate,
    handler: async (request, reply) => {
      await authService.changePassword(request.user.sub, request.body)
      // Bütün oturumlar kapatıldı: panel kullanıcıyı yeni şifresiyle giriş ekranına yönlendirir
      return reply.send({ message: 'Password changed successfully', reloginRequired: true })
    },
  })
}

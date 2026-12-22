import { FastifyInstance } from 'fastify'
import bcrypt from 'bcryptjs'
import { randomBytes } from 'crypto'
import { createError } from '../../common/utils/errors'
import { assertPasswordStrength, revokeSessions } from '../../common/guards/tenant'
import { decryptSecret, encryptSecret } from '../../common/utils/secrets'
import { hashRecovery, newRecoveryCodes, newTotpSecret, sha256, verifyTotp } from './totp'
import { normalizeSlug } from '../../common/utils/slug'
import { ChangePasswordBody } from './auth.schema'

const REFRESH_TOKEN_TTL_DAYS = parseInt(process.env.REFRESH_TOKEN_EXPIRES_IN ?? '7')
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60

// ── Kaba kuvvet koruması ─────────────────────────────────────
// Aynı hesapta art arda MAX_FAILED_LOGINS hatalı denemeden sonra hesap
// LOCK_MINUTES boyunca kilitlenir. IP'den bağımsızdır: panel bütün
// istekleri tek sunucudan ilettiği için IP sınırı tek başına yetmez.
const MAX_FAILED_LOGINS = 5
const LOCK_MINUTES = 15
const REUSE_GRACE_MS = 60_000

/** İki adımlı doğrulamayı kapatan alanlar (yönetici şifre sıfırladığında da kullanılır). */
export const TWO_FACTOR_OFF = { totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecovery: [] as string[] }

// Bütün giriş hatalarında AYNI mesaj: dışarıdan biri "bu kullanıcı var mı",
// "bu hesap kilitli mi", "bu otel var mı" sorularının cevabını öğrenemez.
const GENERIC_LOGIN_ERROR =
  'Kullanıcı adı veya şifre hatalı. Çok fazla hatalı deneme yaptıysanız 15 dakika sonra tekrar deneyin.'

// Kullanıcı bulunamadığında da bir bcrypt karşılaştırması yapılır; yoksa
// yanıt süresindeki farktan kullanıcının var olup olmadığı anlaşılabilir.
const TIMING_EQUALIZER_HASH = bcrypt.hashSync('stayline-timing-equalizer', 10)

export interface LoginInput {
  username: string
  password: string
  /** Eski panel uyumluluğu: otel kimliği */
  hotelId?: string
  /** Yeni: giriş adresindeki otel kısa adı (admin.stayline.net/<kısa-ad>) */
  hotelSlug?: string
  /** İki adımlı doğrulama açıksa: uygulamadaki 6 hane ya da yedek kod */
  otp?: string
}

type UserWithHotel = {
  id: string
  hotelId: string
  username: string
  email: string
  firstName: string
  lastName: string
  role: string
  language: string
  isActive: boolean
  passwordHash: string
  departmentId: string | null
  mustChangePassword: boolean
  failedLoginCount: number
  lockedUntil: Date | null
  totpSecret: string | null
  totpEnabledAt: Date | null
  totpLastStep: number | null
  totpRecovery: string[]
  hotel: { id: string; name: string; slug: string; isActive: boolean }
}

const userWithHotel = {
  hotel: { select: { id: true, name: true, slug: true, isActive: true } },
} as const

export class AuthService {
  constructor(private app: FastifyInstance) {}

  // ── Otel girişi ─────────────────────────────────────────────
  async login(input: LoginInput) {
    const hotel = await this.resolveHotel(input)
    if (!hotel) return this.failGeneric(input.password)

    const identifier = input.username.trim()
    const user = (await this.app.prisma.user.findFirst({
      where: {
        hotelId: hotel.id,
        isActive: true,
        OR: [{ username: identifier }, { email: { equals: identifier, mode: 'insensitive' } }],
      },
      include: userWithHotel,
    })) as UserWithHotel | null

    return this.completeLogin(user, input.password, input.otp)
  }

  // ── Platform girişi (admin.stayline.net) ────────────────────
  // Yalnızca SUPER_ADMIN hesapları, e-posta ile. E-posta veritabanında
  // yalnızca otel içinde benzersiz olduğu için burada SUPER_ADMIN'ler
  // arasında arıyoruz; iki SUPER_ADMIN aynı e-postaya sahipse giriş
  // reddedilir (hotels.routes bunun oluşmasını da engeller).
  async platformLogin(email: string, password: string, otp?: string) {
    const candidates = (await this.app.prisma.user.findMany({
      where: {
        role: 'SUPER_ADMIN',
        isActive: true,
        email: { equals: email.trim(), mode: 'insensitive' },
      },
      include: userWithHotel,
      take: 2,
    })) as UserWithHotel[]

    if (candidates.length > 1) {
      this.app.log.error('Platform girişi: aynı e-postaya sahip birden fazla SUPER_ADMIN var — giriş reddedildi')
      return this.failGeneric(password)
    }
    return this.completeLogin(candidates[0] ?? null, password, otp)
  }

  // ── Oteller arası geçiş (yalnızca SUPER_ADMIN) ──────────────
  async switchHotel(userId: string, targetHotelId: string) {
    const user = (await this.app.prisma.user.findUnique({
      where: { id: userId },
      include: userWithHotel,
    })) as UserWithHotel | null
    // Token'daki rol eski olabilir: yetkiyi her seferinde veritabanından doğrula.
    if (!user || user.role !== 'SUPER_ADMIN' || !user.isActive) {
      throw createError(403, 'Otel değiştirme yetkiniz yok')
    }

    const target = await this.app.prisma.hotel.findUnique({
      where: { id: targetHotelId },
      select: { id: true, name: true, slug: true, isActive: true },
    })
    if (!target) throw createError(404, 'Otel bulunamadı')

    const session = await this.issueSession(user, target.id)
    return { ...session, user: this.publicUser(user, target) }
  }

  // ── Oturum yenileme ─────────────────────────────────────────
  async refreshToken(token: string) {
    const stored = await this.app.prisma.refreshToken.findUnique({
      where: { token: sha256(token) },
      include: { user: { include: userWithHotel } },
    })
    const invalid = () => createError(401, 'Invalid or expired refresh token')

    // Her yenilemede jeton değişir. Çoktan değişmiş bir jeton yeniden gelirse
    // iki kişide birden var demektir: biri çalmış. Hangisi olduğu bilinemez,
    // hesabın bütün oturumları kapanır. (İlk bir dakika sayılmaz: panel aynı
    // anda iki istek atmış ya da cevabı alamamış olabilir.)
    if (stored?.rotatedAt && Date.now() - stored.rotatedAt.getTime() > REUSE_GRACE_MS) {
      await revokeSessions(this.app, stored.userId)
      this.app.log.warn({ userId: stored.userId }, 'Kullanılmış yenileme jetonu tekrar geldi — hesabın bütün oturumları kapatıldı')
      await this.app.prisma.auditLog
        .create({ data: { hotelId: stored.user.hotelId, userId: stored.userId, action: 'SESSION_REUSE_DETECTED', entity: 'User', entityId: stored.userId } })
        .catch(() => undefined)
    }
    if (!stored || stored.revokedAt || stored.expiresAt < new Date()) throw invalid()
    const user = stored.user as unknown as UserWithHotel

    // Eskiden pasife alınan kullanıcı ya da kapatılan otel, elindeki
    // yenileme token'ıyla oturumu sonsuza kadar uzatabiliyordu.
    if (!user.isActive) throw createError(401, 'Invalid or expired refresh token')
    if (!user.hotel.isActive && user.role !== 'SUPER_ADMIN') {
      throw createError(403, 'Hotel account is inactive')
    }

    // Rotate refresh token (security best practice)
    const now = new Date()
    const { count } = await this.app.prisma.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: now, rotatedAt: now },
    })
    if (!count) throw invalid() // aynı anda gelen iki istekten yalnızca biri kazanır

    // Platform yöneticisi başka bir oteldeyse orada kalsın; o otel silinmişse
    // ya da kişi artık SUPER_ADMIN değilse kendi oteline döner.
    let activeHotelId = user.hotelId
    if (stored.activeHotelId && user.role === 'SUPER_ADMIN') {
      const exists = await this.app.prisma.hotel.findUnique({
        where: { id: stored.activeHotelId },
        select: { id: true },
      })
      if (exists) activeHotelId = exists.id
    }

    const session = await this.issueSession(user, activeHotelId)
    return { ...session, mustChangePassword: user.mustChangePassword }
  }

  async logout(userId: string) {
    // Revoke all refresh tokens for user
    await this.app.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    })
  }

  // ── Kimlik bilgisi ──────────────────────────────────────────
  // activeHotelId: token'daki otel. Platform yöneticisi başka bir otele
  // geçtiyse burada O otel döner, kendi kayıtlı oteli değil.
  async getMe(userId: string, activeHotelId: string) {
    const user = await this.app.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        language: true,
        lastLoginAt: true,
        departmentId: true,
        hotelId: true,
        mustChangePassword: true,
        totpEnabledAt: true,
        department: { select: { id: true, name: true, key: true, guestAccess: true } },
      },
    })
    if (!user) throw createError(404, 'User not found')

    const hotel = await this.app.prisma.hotel.findUnique({
      where: { id: activeHotelId },
      select: { id: true, name: true, slug: true, aiEnabled: true, autoTranslate: true },
    })
    if (!hotel) throw createError(404, 'Hotel not found')

    // Panel, menuyu bu iki alana gore kurar:
    //  - departmentName: sef hangi departmanin basinda
    //  - guestAccess: sohbet/misafir/yorum bolumlerini gorebilir mi
    const isOrderTaker = user.role === 'ORDER_TAKER'
    const { hotelId: homeHotelId, totpEnabledAt, ...rest } = user
    return {
      ...rest,
      hotel,
      homeHotelId,
      twoFactorEnabled: totpEnabledAt !== null,
      isPlatformAdmin: user.role === 'SUPER_ADMIN',
      // true: platform yöneticisi kendi kayıtlı oteli dışında bir oteldeyken panel
      // "X otelinin panelindesiniz" şeridini gösterir
      actingInOtherHotel: homeHotelId !== hotel.id,
      departmentName: user.department?.name ?? null,
      guestAccess: isOrderTaker ? (user.department?.guestAccess ?? false) : true,
    }
  }

  // ── Profil ──────────────────────────────────────────────────
  async updateProfile(userId: string, input: { firstName?: string; lastName?: string }) {
    const data: { firstName?: string; lastName?: string } = {}
    if (input.firstName !== undefined) {
      const v = input.firstName.trim()
      if (!v) throw createError(400, 'Ad boş olamaz')
      data.firstName = v
    }
    if (input.lastName !== undefined) {
      const v = input.lastName.trim()
      if (!v) throw createError(400, 'Soyad boş olamaz')
      data.lastName = v
    }
    return this.app.prisma.user.update({
      where: { id: userId },
      data,
      select: { id: true, firstName: true, lastName: true, email: true },
    })
  }

  // E-posta değişikliği mevcut şifreyle doğrulanır: açık bırakılmış bir
  // oturumdan e-postayı değiştirip hesabı ele geçirmek mümkün olmasın.
  // Platform yöneticisinde e-posta GİRİŞ bilgisidir; değişince eskisiyle
  // giriş yapılamaz.
  async changeEmail(userId: string, email: string, currentPassword: string) {
    const user = await this.app.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, hotelId: true, role: true, email: true, passwordHash: true },
    })
    if (!user) throw createError(404, 'User not found')

    const isValid = await bcrypt.compare(currentPassword, user.passwordHash)
    if (!isValid) throw createError(400, 'Mevcut şifre hatalı')

    const next = email.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(next)) throw createError(400, 'Geçerli bir e-posta adresi girin')
    if (next === user.email.toLowerCase()) throw createError(400, 'Yeni e-posta mevcut adresle aynı')

    // Otel içinde benzersiz (veritabanı kuralı); platform yöneticileri arasında da
    const clash = await this.app.prisma.user.count({
      where: {
        NOT: { id: user.id },
        email: { equals: next, mode: 'insensitive' },
        OR: [{ hotelId: user.hotelId }, ...(user.role === 'SUPER_ADMIN' ? [{ role: 'SUPER_ADMIN' as const }] : [])],
      },
    })
    if (clash > 0) throw createError(409, 'Bu e-posta başka bir hesapta kayıtlı')

    await this.app.prisma.user.update({ where: { id: user.id }, data: { email: next } })
    return { email: next, wasPlatformLogin: user.role === 'SUPER_ADMIN' }
  }

  async changePassword(userId: string, { currentPassword, newPassword }: ChangePasswordBody) {
    const user = await this.app.prisma.user.findUnique({ where: { id: userId } })
    if (!user) throw createError(404, 'User not found')

    const isValid = await bcrypt.compare(currentPassword, user.passwordHash)
    if (!isValid) throw createError(400, 'Current password is incorrect')

    assertPasswordStrength(newPassword, [user.username, user.firstName, user.lastName])
    if (newPassword === currentPassword) {
      throw createError(400, 'Yeni şifre mevcut şifreyle aynı olamaz')
    }

    const saltRounds = parseInt(process.env.BCRYPT_SALT_ROUNDS ?? '12')
    const passwordHash = await bcrypt.hash(newPassword, saltRounds)

    await this.app.prisma.user.update({
      where: { id: userId },
      data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null },
    })
    await revokeSessions(this.app, userId) // diğer cihazlar dahil yeniden giriş
  }

  // ── İki adımlı doğrulama ────────────────────────────────────

  /** Anahtar üretir; kullanıcı uygulamasındaki kodu girene kadar devreye girmez. */
  async setupTwoFactor(userId: string, currentPassword: string) {
    const user = await this.requirePassword(userId, currentPassword)
    if (user.totpEnabledAt) throw createError(409, 'İki adımlı doğrulama zaten açık')
    const secret = newTotpSecret()
    await this.app.prisma.user.update({ where: { id: userId }, data: { totpSecret: encryptSecret(secret), totpLastStep: null } })
    const label = encodeURIComponent(`StayLine:${user.role === 'SUPER_ADMIN' ? user.email : user.username}`)
    return { secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=StayLine` }
  }

  async enableTwoFactor(userId: string, code: string) {
    const user = await this.app.prisma.user.findUniqueOrThrow({ where: { id: userId } })
    if (user.totpEnabledAt) throw createError(409, 'İki adımlı doğrulama zaten açık')
    const step = user.totpSecret ? verifyTotp(decryptSecret(user.totpSecret), code, null) : null
    if (step === null) throw createError(400, 'Kod yanlış. Uygulamadaki güncel kodu girin.')
    const recoveryCodes = newRecoveryCodes()
    await this.app.prisma.user.update({
      where: { id: userId },
      data: { totpEnabledAt: new Date(), totpLastStep: step, totpRecovery: recoveryCodes.map(hashRecovery) },
    })
    return { recoveryCodes }
  }

  async disableTwoFactor(userId: string, currentPassword: string, code: string) {
    const user = await this.requirePassword(userId, currentPassword)
    if (!user.totpEnabledAt) return
    if (!(await this.consumeSecondFactor(user, code))) throw createError(400, 'Kod yanlış')
    await this.app.prisma.user.update({ where: { id: userId }, data: TWO_FACTOR_OFF })
  }

  private async requirePassword(userId: string, password: string) {
    const user = await this.app.prisma.user.findUnique({ where: { id: userId } })
    if (!user) throw createError(404, 'User not found')
    if (!(await bcrypt.compare(password, user.passwordHash))) throw createError(400, 'Mevcut şifre hatalı')
    return user
  }

  /** Kodu doğrular ve kullanılmış sayar; aynı kod ya da yedek kod ikinci kez geçmez. */
  private async consumeSecondFactor(user: { id: string; totpSecret: string | null; totpLastStep: number | null; totpRecovery: string[] }, code: string) {
    const step = user.totpSecret ? verifyTotp(decryptSecret(user.totpSecret), code, user.totpLastStep) : null
    if (step !== null) {
      const { count } = await this.app.prisma.user.updateMany({
        where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data: { totpLastStep: step },
      })
      return count === 1
    }
    const hash = hashRecovery(code)
    if (!user.totpRecovery.includes(hash)) return false
    const { count } = await this.app.prisma.user.updateMany({
      where: { id: user.id, totpRecovery: { has: hash } },
      data: { totpRecovery: user.totpRecovery.filter((h) => h !== hash) },
    })
    return count === 1
  }

  // ── Yardımcılar ─────────────────────────────────────────────

  private async resolveHotel(input: LoginInput) {
    const select = { id: true } as const
    if (input.hotelSlug) {
      const slug = normalizeSlug(input.hotelSlug)
      if (!slug) return null
      return this.app.prisma.hotel.findUnique({ where: { slug }, select })
    }
    if (input.hotelId) {
      return this.app.prisma.hotel.findUnique({ where: { id: input.hotelId }, select }).catch(() => null)
    }
    return null
  }

  private async failGeneric(password: string): Promise<never> {
    await bcrypt.compare(password, TIMING_EQUALIZER_HASH)
    throw createError(401, GENERIC_LOGIN_ERROR)
  }

  private async completeLogin(user: UserWithHotel | null, password: string, otp?: string) {
    if (!user) return this.failGeneric(password)

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      return this.failGeneric(password)
    }

    const isValid = await bcrypt.compare(password, user.passwordHash)
    if (!isValid) {
      await this.registerFailedLogin(user.id)
      throw createError(401, GENERIC_LOGIN_ERROR)
    }

    // Şifre doğru; iki adımlı doğrulama açıksa kod da gerekir. Yanlış kod da
    // hatalı deneme sayılır, yoksa 6 hane denene denene bulunurdu.
    if (user.totpEnabledAt) {
      if (!otp?.trim()) throw Object.assign(createError(401, 'Doğrulama kodunu girin'), { code: 'OTP_REQUIRED' })
      if (!(await this.consumeSecondFactor(user, otp))) {
        await this.registerFailedLogin(user.id)
        throw Object.assign(createError(401, 'Doğrulama kodu yanlış ya da süresi geçti'), { code: 'OTP_INVALID' })
      }
    }

    // Platform yöneticisi, kayıtlı oteli kapalı olsa da girebilmeli
    if (!user.hotel.isActive && user.role !== 'SUPER_ADMIN') {
      throw createError(403, 'Hotel account is inactive')
    }

    await this.app.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), failedLoginCount: 0, lockedUntil: null },
    })

    const session = await this.issueSession(user, user.hotelId)
    return {
      ...session,
      mustChangePassword: user.mustChangePassword,
      user: this.publicUser(user, user.hotel),
    }
  }

  private async registerFailedLogin(userId: string) {
    // Atomik artırma: aynı anda gelen hatalı denemeler sayacı atlatamaz.
    const updated = await this.app.prisma.user.update({
      where: { id: userId },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true, username: true, hotelId: true },
    })
    if (updated.failedLoginCount >= MAX_FAILED_LOGINS) {
      await this.app.prisma.user.update({
        where: { id: userId },
        data: { failedLoginCount: 0, lockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) },
      })
      this.app.log.warn(
        { userId, hotelId: updated.hotelId },
        `Hesap ${LOCK_MINUTES} dakika kilitlendi: art arda ${MAX_FAILED_LOGINS} hatalı giriş`,
      )
    }
  }

  /** Erişim + yenileme token'ı üretir. activeHotelId: oturumun geçerli olduğu otel. */
  private async issueSession(user: UserWithHotel, activeHotelId: string) {
    const inHomeHotel = activeHotelId === user.hotelId
    const accessToken = this.app.jwt.sign({
      sub: user.id,
      hotelId: activeHotelId,
      role: user.role,
      // Departman yalnızca kişinin kendi otelinde anlamlı
      departmentId: inHomeHotel ? (user.departmentId ?? null) : null,
      ...(user.mustChangePassword ? { pwc: true } : {}),
    })

    const refreshToken = randomBytes(32).toString('base64url')
    const expiresAt = new Date()
    expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_TTL_DAYS)
    await this.app.prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: sha256(refreshToken),
        expiresAt,
        activeHotelId: inHomeHotel ? null : activeHotelId,
      },
    })

    return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS }
  }

  private publicUser(user: UserWithHotel, hotel: { id: string; name: string; slug: string }) {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      language: user.language,
      mustChangePassword: user.mustChangePassword,
      isPlatformAdmin: user.role === 'SUPER_ADMIN',
      hotel: { id: hotel.id, name: hotel.name, slug: hotel.slug },
    }
  }
}

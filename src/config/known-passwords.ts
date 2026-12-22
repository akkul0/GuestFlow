import bcrypt from 'bcryptjs'
import { FastifyInstance } from 'fastify'
import { revokeSessions } from '../common/guards/tenant'

// Eski kurulum dosyalarındaki örnek şifreler. Depo herkese açık olduğu için
// herkes biliyor; hâlâ kullanan hesap ilk girişte şifresini değiştirir.
const KNOWN = ['Admin123!', 'Agent123!']

export async function flagKnownPasswords(app: FastifyInstance): Promise<number> {
  const users = await app.prisma.user.findMany({
    where: { isActive: true, mustChangePassword: false },
    select: { id: true, username: true, passwordHash: true, hotel: { select: { slug: true } } },
  })
  let flagged = 0
  for (const u of users) {
    const matches = await Promise.all(KNOWN.map((p) => bcrypt.compare(p, u.passwordHash)))
    if (!matches.some(Boolean)) continue
    await app.prisma.user.update({ where: { id: u.id }, data: { mustChangePassword: true } })
    await revokeSessions(app, u.id)
    app.log.warn({ username: u.username, hotel: u.hotel.slug }, 'GÜVENLİK: bu hesap örnek kurulum şifresini kullanıyor; hemen giriş yapıp değiştirin')
    flagged++
  }
  return flagged
}

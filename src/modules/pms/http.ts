import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { PmsError } from './types'

// Otel yöneticisinin girdiği adrese sunucudan istek atıyoruz. İç ağdaki
// servislere (veritabanı, yapay zekâ sunucusu, yönlendirici) erişim kapısı
// olmasın diye yalnızca dış adreslere izin verilir.

function isPrivate(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, '')
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number)
    return a === 10 || a === 127 || a === 0 || a >= 224 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
  }
  return v === '::1' || v === '::' || /^(fc|fd|fe[89ab]|ff)/.test(v)
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PmsError(`Adres geçersiz: ${raw}`)
  }
  if (process.env.PMS_ALLOW_PRIVATE === '1') return url
  if (url.protocol !== 'https:') throw new PmsError('Adres https:// ile başlamalı')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((r) => r.address)
  if (!ips.length) throw new PmsError(`Sunucu bulunamadı: ${host}`)
  if (ips.some(isPrivate)) throw new PmsError('İç ağ adresleri kullanılamaz')
  return url
}

export async function pmsRequest(rawUrl: string, init: RequestInit & { label: string }): Promise<{ status: number; json: any }> {
  const url = await assertPublicUrl(rawUrl)
  let res: Response
  try {
    // Yönlendirme izlenmez: denetlenmemiş bir adrese gidilmesin
    res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  } catch (err: any) {
    throw new PmsError(err?.name === 'TimeoutError' ? `${init.label}: 30 saniyede cevap gelmedi` : `${init.label}: bağlanılamadı`)
  }
  const text = await res.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* JSON değil */
  }
  if (res.status === 401 || res.status === 403) throw new PmsError(`${init.label}: kullanıcı bilgileri kabul edilmedi (${res.status})`)
  if (res.status >= 300) {
    const reason = json?.message ?? json?.error_description ?? json?.detail ?? json?.title ?? ''
    throw new PmsError(`${init.label}: ${res.status}${reason ? ` — ${String(reason).slice(0, 200)}` : ''}`)
  }
  if (text && json === null) throw new PmsError(`${init.label}: cevap JSON değil`)
  return { status: res.status, json }
}

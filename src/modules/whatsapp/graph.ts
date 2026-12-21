// ─────────────────────────────────────────────────────────────
// META GRAPH API — tek yerden
// Gönderim, medya indirme ve yükleme. Eskiden aynı fetch bloğu altı dosyada
// tekrarlanıyordu; zaman aşımı yoktu ve token'ın hangi adrese gideceği
// "adresin içinde facebook geçiyor mu" diye bakılıyordu.
// ─────────────────────────────────────────────────────────────

export const graphVersion = () => process.env.WA_API_VERSION ?? 'v21.0'
export const graphUrl = (path: string) =>
  `${(process.env.WA_GRAPH_URL ?? 'https://graph.facebook.com').replace(/\/+$/, '')}/${graphVersion()}/${path}`

export interface WaAccount {
  waAccessToken: string | null
  waPhoneNumberId: string | null
}

export class GraphError extends Error {
  constructor(message: string, public status: number, public code: number | null, public details: string | null) {
    super(message)
    this.name = 'GraphError'
  }
}

async function graphPost(account: WaAccount, path: string, body: unknown): Promise<any> {
  const res = await fetch(graphUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.waAccessToken}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  })
  const json: any = await res.json().catch(() => ({}))
  if (!res.ok || json?.error) {
    const e = json?.error ?? {}
    throw new GraphError(e.message ?? `Meta ${res.status}`, res.status, e.code ?? null, e.error_data?.details ?? null)
  }
  return json
}

const messageIdOf = (json: any): string | null => json?.messages?.[0]?.id ?? null

export async function sendText(account: WaAccount, to: string, body: string): Promise<string | null> {
  return messageIdOf(
    await graphPost(account, `${account.waPhoneNumberId}/messages`, {
      messaging_product: 'whatsapp', to, type: 'text',
      // Meta'nın metin sınırı 4096 karakter
      text: { body: body.length > 4096 ? body.slice(0, 4093) + '…' : body, preview_url: false },
    }),
  )
}

export async function sendTemplate(
  account: WaAccount, to: string, name: string, lang: string, variables: string[] = [],
): Promise<string | null> {
  // Şablon değişkenlerinde satır sonu ve art arda 4+ boşluk Meta'da hata verir
  const clean = (v: string) => v.replace(/\s+/g, ' ').trim().slice(0, 900) || '-'
  return messageIdOf(
    await graphPost(account, `${account.waPhoneNumberId}/messages`, {
      messaging_product: 'whatsapp', to, type: 'template',
      template: {
        name, language: { code: lang },
        ...(variables.length && {
          components: [{ type: 'body', parameters: variables.map((v) => ({ type: 'text', text: clean(v) })) }],
        }),
      },
    }),
  )
}

export async function sendImage(account: WaAccount, to: string, mediaId: string, caption?: string): Promise<string | null> {
  return messageIdOf(
    await graphPost(account, `${account.waPhoneNumberId}/messages`, {
      messaging_product: 'whatsapp', to, type: 'image', image: { id: mediaId, ...(caption && { caption }) },
    }),
  )
}

/** Dosyayı otelin numarasına yükler; dönen kimlikle personele iletilebilir. */
export async function uploadMedia(account: WaAccount, data: Buffer, mimeType: string): Promise<string | null> {
  const form = new FormData()
  form.append('messaging_product', 'whatsapp')
  form.append('type', mimeType)
  form.append('file', new Blob([new Uint8Array(data)], { type: mimeType }), `dosya.${mimeType.split('/')[1] ?? 'bin'}`)
  const res = await fetch(graphUrl(`${account.waPhoneNumberId}/media`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.waAccessToken}` },
    body: form,
    signal: AbortSignal.timeout(30_000),
  })
  const json: any = await res.json().catch(() => ({}))
  return res.ok ? (json?.id ?? null) : null
}

const META_HOSTS = ['facebook.com', 'fbsbx.com', 'whatsapp.net', 'fbcdn.net']

/** Token yalnızca gerçekten Meta'ya ait bir ana makineye gönderilir. */
export function isMetaUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (process.env.WA_GRAPH_URL && url.startsWith(process.env.WA_GRAPH_URL)) return true
    return u.protocol === 'https:' && META_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))
  } catch {
    return false
  }
}

const MAX_MEDIA_BYTES = 20 * 1024 * 1024

export async function downloadMedia(url: string, token: string | null): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!isMetaUrl(url)) return null
  try {
    const res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) return null
    if (Number(res.headers.get('content-length') ?? 0) > MAX_MEDIA_BYTES) return null
    const buffer = Buffer.from(await res.arrayBuffer())
    if (buffer.length > MAX_MEDIA_BYTES) return null
    return { buffer, mimeType: (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0] }
  } catch {
    return null
  }
}

/** En fazla 3 düğmeli mesaj (yalnızca 24 saat penceresi açıkken gider). */
export async function sendButtons(
  account: WaAccount, to: string, body: string, buttons: { id: string; title: string }[],
): Promise<string | null> {
  return messageIdOf(
    await graphPost(account, `${account.waPhoneNumberId}/messages`, {
      messaging_product: 'whatsapp', to, type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body.slice(0, 1024) },
        action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
      },
    }),
  )
}

/**
 * Misafirin adını şablona koyar; şablonda değişken yoksa değişkensiz gönderir.
 * Meta değişken sayısı tutmayınca 132000 koduyla reddeder. Eskiden bu kod hata
 * METNİNDE aranıyordu ve metin dile/sürüme göre değişince ikinci deneme olmuyordu.
 */
export async function sendTemplateWithName(account: WaAccount, to: string, name: string, lang: string, guestName: string): Promise<string | null> {
  try {
    return await sendTemplate(account, to, name, lang, [guestName])
  } catch (err) {
    if (err instanceof GraphError && err.code === 132000) return sendTemplate(account, to, name, lang)
    throw err
  }
}

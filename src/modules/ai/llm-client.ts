import Anthropic from '@anthropic-ai/sdk'

/*
 * Yapay zekâ bağlantısı.
 *
 *   AI_PROVIDER=local      → Varsayılan. Kendi sunucumuzdaki Ollama; misafir verisi yurt dışına çıkmaz
 *   AI_PROVIDER=anthropic  → Claude API. DİKKAT: mesajlar yurt dışına gider; gizlilik
 *                            politikası bunun olmadığını söylüyor, açmadan önce değişmeli.
 *                            Ayar silinir ya da yanlış yazılırsa yerelde kalınır.
 *
 * Yerel ayarlar:
 *   LOCAL_LLM_URL         Ollama adresi (varsayılan http://ollama:11434)
 *   LOCAL_LLM_MODEL       Asıl model. Kurulu değilse sunucudaki en büyük
 *                         sohbet modeli kullanılır (sistem susmaz, loga yazar).
 *   LOCAL_LLM_FAST_MODEL  Kısa işler için model; boşsa asıl model.
 *   LOCAL_LLM_NUM_CTX     Bağlam penceresi (varsayılan 12288). ÖNEMLİ: Ollama'ya
 *                         söylenmezse küçük kartlarda 4096'ya düşebilir ve otel
 *                         bilgisinin BAŞI sessizce kesilir. Ses asistanıyla aynı
 *                         olmalı; farklıysa Ollama her geçişte modeli yeniden yükler.
 *   LOCAL_LLM_TIMEOUT_MS  Tek istek süre sınırı (varsayılan 120000)
 */

type TextBlock = { type: 'text'; text: string }
type ImageBlock = { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
export type LlmBlock = TextBlock | ImageBlock
export type LlmMessage = { role: 'user' | 'assistant'; content: string | LlmBlock[] }

export interface LlmParams {
  /** smart: misafire giden cevap · fast: çeviri, sınıflandırma */
  tier: 'smart' | 'fast'
  system: string
  messages: LlmMessage[]
  maxTokens: number
  temperature?: number
  /** Verilirse model bu şemaya uyan JSON üretmeye zorlanır. */
  schema?: Record<string, unknown>
  /** Otel bazında seçilmiş Claude modeli (yalnızca anthropic). */
  model?: string | null
}

export interface LlmClient {
  provider: 'anthropic' | 'local'
  label: string
  complete(params: LlmParams): Promise<string>
}

type Log = { warn: (obj: object, msg: string) => void }

export const DEFAULT_SMART_MODEL = 'claude-sonnet-5-6'
export const DEFAULT_FAST_MODEL = 'claude-haiku-5-5'
export const DEFAULT_LOCAL_MODEL = 'gemma4:26b-a4b-it-qat'

export function aiProvider(): 'anthropic' | 'local' {
  return (process.env.AI_PROVIDER ?? '').trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'local'
}

export function createLlmClient(log?: Log): LlmClient {
  return aiProvider() === 'local' ? new OllamaClient(log) : new ClaudeClient()
}

class ClaudeClient implements LlmClient {
  provider = 'anthropic' as const
  label = 'Anthropic (Claude)'
  private client: Anthropic | null = null

  async complete(p: LlmParams): Promise<string> {
    this.client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 3, timeout: 30_000 })
    const model =
      p.tier === 'fast'
        ? process.env.ANTHROPIC_FAST_MODEL || DEFAULT_FAST_MODEL
        : p.model || process.env.ANTHROPIC_MODEL || DEFAULT_SMART_MODEL
    const system = p.schema
      ? `${p.system}\n\nYalnızca şu JSON şemasına uyan tek bir JSON nesnesi yaz, başka hiçbir şey yazma:\n${JSON.stringify(p.schema)}`
      : p.system
    const res = await this.client.messages.create({
      model,
      max_tokens: p.maxTokens,
      system,
      messages: p.messages as Anthropic.MessageParam[],
    })
    const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim()
    return p.schema ? extractJson(text) : text
  }
}

/** Ollama /api/chat istemcisi. */
export class OllamaClient implements LlmClient {
  provider = 'local' as const
  label: string
  private baseUrl = (process.env.LOCAL_LLM_URL || 'http://ollama:11434').replace(/\/+$/, '')
  private model = process.env.LOCAL_LLM_MODEL || DEFAULT_LOCAL_MODEL
  private fastModel = process.env.LOCAL_LLM_FAST_MODEL || this.model
  private timeoutMs = parseInt(process.env.LOCAL_LLM_TIMEOUT_MS || '', 10) || 120_000
  private numCtx = parseInt(process.env.LOCAL_LLM_NUM_CTX || '', 10) || 12_288
  private sendThink = true

  constructor(private log?: Log) {
    this.label = `Yerel model (${this.model})`
  }

  async complete(p: LlmParams): Promise<string> {
    const messages: { role: string; content: string; images?: string[] }[] = [{ role: 'system', content: p.system }]
    for (const m of p.messages) {
      if (typeof m.content === 'string') {
        messages.push({ role: m.role, content: m.content })
        continue
      }
      const text = m.content.filter((b): b is TextBlock => b.type === 'text').map((b) => b.text).join('\n')
      const images = m.content.filter((b): b is ImageBlock => b.type === 'image').map((b) => b.source.data)
      messages.push({ role: m.role, content: text, ...(images.length && { images }) })
    }

    const json = await this.chat({
      model: p.tier === 'fast' ? this.fastModel : this.model,
      messages,
      stream: false,
      keep_alive: -1, // model bellekte kalsın; ilk yükleme uzun sürer
      ...(p.schema && { format: p.schema }),
      options: { num_predict: p.maxTokens, num_ctx: this.numCtx, temperature: p.temperature ?? (p.schema ? 0 : 0.3) },
    })
    const text = String(json?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()
    return p.schema ? extractJson(text) : text
  }

  private async chat(body: Record<string, any>): Promise<any> {
    // "Düşünme" çıktısı istemiyoruz: misafir bekliyor
    if (this.sendThink) body.think = false
    let res = await this.post(body)
    if (res.status === 400 && 'think' in body && /think/i.test(res.detail)) {
      this.sendThink = false
      delete body.think
      res = await this.post(body)
    }
    if (res.status === 404) {
      const other = await this.installedModel(body.model)
      if (other) {
        this.log?.warn({ istenen: body.model, kullanilan: other }, 'Ayardaki yerel model kurulu değil; kurulu olan kullanılıyor')
        if (body.model === this.fastModel) this.fastModel = other
        if (body.model === this.model) this.model = other
        this.label = `Yerel model (${this.model})`
        res = await this.post({ ...body, model: other })
      }
    }
    if (res.status !== 200) {
      const err: any = new Error(`Yerel model ${res.status}: ${res.detail}`)
      err.status = res.status
      throw err
    }
    return res.json
  }

  private async installedModel(missing: string): Promise<string | null> {
    try {
      const r = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) })
      const list: { name: string; size: number }[] = ((await r.json()) as any).models ?? []
      return (
        list
          .filter((m) => m.name !== missing && !/embed|bge|minilm/i.test(m.name))
          .sort((a, b) => b.size - a.size)[0]?.name ?? null
      )
    } catch {
      return null
    }
  }

  private async post(body: Record<string, unknown>): Promise<{ status: number; json?: any; detail: string }> {
    try {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (!res.ok) return { status: res.status, detail: (await res.text().catch(() => '')).slice(0, 300) }
      return { status: 200, json: await res.json(), detail: '' }
    } catch (err: any) {
      if (err?.name === 'TimeoutError') return { status: 504, detail: `${this.timeoutMs} ms içinde cevap gelmedi` }
      throw err
    }
  }
}

/** Metindeki ilk JSON nesnesini ya da dizisini döndürür; yoksa metni aynen. */
export function extractJson(text: string): string {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.search(/[\[{]/)
  if (start < 0) return cleaned
  const open = cleaned[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inStr = false
  for (let i = start; i < cleaned.length; i++) {
    const c = cleaned[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === open) depth++
    else if (c === close && --depth === 0) return cleaned.slice(start, i + 1)
  }
  return cleaned
}

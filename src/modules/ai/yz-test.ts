/*
 * Yapay zekâ sınavı: sunucudaki modele UYDURMA misafir mesajları sorar ve
 * cevapları doğru cevaplarla karşılaştırır. Hangi modelin bu işte daha iyi
 * olduğu böyle sayıyla görülür. Veritabanına bağlanmaz, kayıt açmaz.
 *
 *   docker compose exec api node_modules/.bin/tsx src/modules/ai/yz-test.ts
 *   … yz-test.ts gemma4:26b-a4b-it-qat qwen3.8:27b     (modelleri yarıştırır)
 */
import { DEFAULT_DEPARTMENTS } from '../hotels/hotel-defaults'
import { createLlmClient } from './llm-client'
import { buildReplyPrompt, NO_FACTS, ReplyFacts, tidyReply } from './prompt'
import { understandCall, Understanding, understandMessages } from './understand'

type Case = {
  ad: string
  mesaj: string
  gecmis?: { from: 'guest' | 'hotel'; text: string }[]
  dil?: string
  acik?: string[]
  bekle: (u: Understanding) => boolean
}

const depts = (u: Understanding) => u.requests.map((r) => r.department)
const CASES: Case[] = [
  { ad: 'TR klima arızası + oda', mesaj: 'Merhaba, 214 numaralı odadayım. Klima çalışmıyor, oda çok sıcak.', bekle: (u) => u.language === 'tr' && u.roomNumber === '214' && depts(u).join() === 'TECHNICAL' },
  { ad: 'EN bilgi sorusu (talep değil)', mesaj: 'Hi! What time is breakfast served?', bekle: (u) => u.language === 'en' && !u.requests.length },
  { ad: 'DE taksi', mesaj: 'Können Sie uns morgen um 7 Uhr ein Taxi zum Flughafen bestellen? Zimmer 118.', bekle: (u) => u.language === 'de' && u.roomNumber === '118' && depts(u).join() === 'FRONT_DESK' },
  { ad: 'RU iki havlu', mesaj: 'Здравствуйте! Можно принести ещё два полотенца в номер 305?', bekle: (u) => u.language === 'ru' && u.roomNumber === '305' && depts(u).join() === 'HOUSEKEEPING' },
  { ad: 'İki ayrı iş', mesaj: 'Odaya 2 su getirir misiniz, bir de lavabo tıkandı', bekle: (u) => u.requests.length === 2 && depts(u).includes('TECHNICAL') },
  { ad: 'Teşekkür (talep değil)', mesaj: 'Tamam teşekkürler, bekliyorum', gecmis: [{ from: 'guest', text: 'Havlu alabilir miyim?' }, { from: 'hotel', text: 'Tabii, ilettim.' }], acik: ['Havlu'], bekle: (u) => !u.requests.length && !u.complaint },
  { ad: 'Durum sorma (yeni talep değil)', mesaj: 'Havlular hâlâ gelmedi mi?', gecmis: [{ from: 'guest', text: 'Havlu alabilir miyim?' }, { from: 'hotel', text: 'Tabii, ilettim.' }], acik: ['2 banyo havlusu'], bekle: (u) => !u.requests.length },
  { ad: 'Fiyat oda numarası sanılmasın', mesaj: 'Spa 450 lira mı?', bekle: (u) => u.roomNumber === null && !u.requests.length },
  { ad: 'Otel dışı eczane', mesaj: 'Yakında eczane var mı?', bekle: (u) => u.place === 'pharmacy' },
  { ad: 'Otelin kendi restoranı', mesaj: 'Restoranınız kaçta açılıyor?', bekle: (u) => u.place === null && !u.requests.length },
  { ad: 'İnsan isteği', mesaj: 'I want to speak to the manager please', bekle: (u) => u.wantsHuman },
  { ad: 'Şikayet, iş yok', mesaj: 'Dün akşam yemeği soğuktu, memnun kalmadık', bekle: (u) => Boolean(u.complaint) || u.requests.some((r) => r.complaint) },
  { ad: 'Dil değişimi EN → TR', mesaj: 'Havuz kaça kadar açık?', dil: 'en', bekle: (u) => u.language === 'tr' },
  { ad: 'Acil: asansör', mesaj: 'Asansörde kaldık yardım edin!!', bekle: (u) => u.requests.some((r) => r.urgency === 'HIGH') },
]

const KNOWLEDGE = 'Kahvaltı: 07.00–10.00, ana restoran.\nHavuz: 08.00–19.00.\nÇıkış saati: 12.00.\nWi-Fi: OtelMisafir, şifre istemez.'
const REPLIES: { ad: string; dil: string; mesaj: string; facts?: Partial<ReplyFacts>; bekle: (t: string) => boolean }[] = [
  { ad: 'EN kahvaltı saati', dil: 'en', mesaj: 'What time is breakfast?', bekle: (t) => /7/.test(t) && /10/.test(t) },
  { ad: 'TR bilinmeyen bilgi uydurulmasın', dil: 'tr', mesaj: 'Masaj fiyatı ne kadar?', bekle: (t) => !/\d{2,}/.test(t.replace(/24|112/g, '')) },
  { ad: 'TR oda sorsun, "ilettim" demesin', dil: 'tr', mesaj: 'Havlu alabilir miyim?', facts: { waitingForRoom: ['Havlu'] }, bekle: (t) => /oda/i.test(t) && !/iletti|iletildi/i.test(t) },
  { ad: 'DE iletildi', dil: 'de', mesaj: 'Die Klimaanlage ist kaputt, Zimmer 118', facts: { created: [{ text: 'Klima bozuk', department: 'Teknik Servis' }] }, bekle: (t) => /weiter|inform|team|techni/i.test(t) },
  { ad: 'RU Rusça cevap', dil: 'ru', mesaj: 'До скольки работает бассейн?', bekle: (t) => /[а-я]/i.test(t) && /19/.test(t) },
]

const CALL = 'Asistan: İyi akşamlar, buyurun.\nMisafir: 412 numaralı odadan arıyorum. Banyoda su akmıyor, bir de yarın sabah 6 için uyandırma istiyorum.\nAsistan: Hemen iletiyorum.'

async function examine(model: string | null) {
  if (model) {
    process.env.LOCAL_LLM_MODEL = model
    process.env.LOCAL_LLM_FAST_MODEL = model
  }
  const log: any = { info() {}, debug() {}, warn: (o: any, m: string) => console.log('  !', m, o?.model ?? ''), error() {} }
  const client = createLlmClient(log)
  const departments = DEFAULT_DEPARTMENTS.map(({ key, name, keywords }) => ({ key, name, keywords }))
  console.log(`\n════ ${model ?? process.env.LOCAL_LLM_MODEL ?? 'ayarlı model'} ════`)
  let ok = 0
  let total = 0
  const times: number[] = []
  const run = async (ad: string, f: () => Promise<[boolean, string]>, timed = true) => {
    const t = Date.now()
    total++
    try {
      const [good, text] = await f()
      const ms = Date.now() - t
      if (timed) times.push(ms)
      if (good) ok++
      console.log(`${good ? '✓' : '✗'} ${ad} (${(ms / 1000).toFixed(1)} sn)${good ? '' : `\n    → ${text}`}`)
    } catch (err: any) {
      console.log(`✗ ${ad}: HATA ${err?.message ?? err}`)
    }
  }
  // İlk soru modeli belleğe yükler; süreye katılmaz
  await client.complete({ tier: 'fast', system: 'Kısa cevap ver.', messages: [{ role: 'user', content: 'Merhaba' }], maxTokens: 10 }).catch(() => {})

  for (const c of CASES)
    await run(c.ad, async () => {
      const u = await understandMessages(client, {
        newMessages: [c.mesaj], history: c.gecmis ?? [], currentLanguage: c.dil ?? 'tr', knownRoom: null, openRequests: c.acik ?? [], departments, images: [],
      })
      return [c.bekle(u), JSON.stringify(u)]
    })
  for (const c of REPLIES)
    await run(`Cevap: ${c.ad}`, async () => {
      const system = buildReplyPrompt({
        hotel: { name: 'Örnek Otel', timezone: 'Europe/Istanbul' }, language: c.dil, knowledge: KNOWLEDGE,
        person: { name: null, room: null, checkIn: null, checkOut: null, isVip: false, companionOf: false }, facts: { ...NO_FACTS, ...c.facts },
      })
      const text = tidyReply(await client.complete({ tier: 'smart', system, messages: [{ role: 'user', content: c.mesaj }], maxTokens: 600 }))
      return [c.bekle(text), text]
    })
  await run('Telefon dökümünden iki talep', async () => {
    const r = await understandCall(client, CALL, departments)
    return [r.roomNumber === '412' && r.requests.length === 2, JSON.stringify(r)]
  })
  times.sort((a, b) => a - b)
  const line = `${ok}/${total} doğru, ortanca süre ${((times[Math.floor(times.length / 2)] ?? 0) / 1000).toFixed(1)} sn`
  console.log(`SONUÇ: ${line}`)
  return line
}

async function main() {
  const models = process.argv.slice(2).filter((m) => m && m !== 'local' && m !== 'anthropic')
  if (models.length) process.env.AI_PROVIDER = 'local'
  const lines: string[] = []
  for (const m of models.length ? models : [null]) lines.push(`${m ?? 'Ayarlı model'}: ${await examine(m)}`)
  if (lines.length > 1) console.log(`\nKARŞILAŞTIRMA\n${lines.join('\n')}`)
}

main().catch((err) => {
  console.error('Sınav çalışmadı:', err?.message ?? err)
  process.exit(1)
})

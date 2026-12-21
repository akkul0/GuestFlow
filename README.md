# StayLine API

Otellerin WhatsApp ve telefon üzerinden misafir iletişimi: gelen mesajı anlar, cevaplar, talebi ilgili departmana iletir.

Node 22 · TypeScript · Fastify 5 · Prisma 7 · PostgreSQL · Redis · yerel yapay zekâ (Ollama)

## Klasörler

| Yer | İş |
|---|---|
| `src/modules/chat/inbound.ts` | Gelen mesaj hattı: kaydet → birleştir → anla → talep aç → cevapla |
| `src/modules/ai` | Model bağlantısı, mesajı anlama, cevap yazma, model sınavı (`yz-test.ts`) |
| `src/modules/orders` | Talepler, vardiyalar, personel bildirimi, gecikme uyarısı |
| `src/modules/pms` | Otel programı (PMS) bağlantıları ve eşitleme |
| `src/modules/realtime` | Panele canlı güncelleme (SSE) |
| `src/modules/voice` | Telefon görüşmesinden talep açma |
| `ses` | Sesli asistan (ayrı imajlar) |

## Geliştirme

```bash
npm ci
npx prisma generate
npm run db:migrate      # DATABASE_URL gerekir
npm run db:seed         # demo oteli
npm run dev
npm test                # TEST_DATABASE_URL ve TEST_REDIS_URL; veritabanındaki HER ŞEY silinir
```

## Ortam değişkenleri

| Ad | Açıklama |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Zorunlu |
| `MIGRATE_DATABASE_URL` | Şema değiştirme yetkili hesap (yoksa `DATABASE_URL`) |
| `JWT_SECRET`, `ENCRYPTION_KEY` | Zorunlu, en az 32 karakter. `ENCRYPTION_KEY` kaybolursa kayıtlı bağlantılar açılamaz |
| `META_APP_SECRET`, `WA_VERIFY_TOKEN` | WhatsApp bildirimlerinin doğrulanması |
| `AI_PROVIDER=local`, `LOCAL_LLM_URL`, `LOCAL_LLM_MODEL` | Yerel model |
| `LOCAL_LLM_NUM_CTX` | Bağlam boyu (varsayılan 12288); sesli asistanla aynı olmalı |
| `WHISPER_URL` | Sesli mesajları yazıya çeviren sunucu |
| `VOICE_API_SECRET` | Sesli asistanın anahtarı |
| `AI_DEBOUNCE_MS` | Art arda mesajları birleştirme süresi (varsayılan 1500) |
| `GOOGLE_PLACES_API_KEY`, `OPENWEATHER_API_KEY` | İsteğe bağlı: çevre ve hava |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, `ALERT_EMAIL` | Rapor ve alarm e-postaları |

## PMS bağlantısı

Panel → Ayarlar → PMS. Hazır bağlayıcılar: Elektraweb, Oracle OPERA Cloud, JSON adresi.
Programın kendisi göndermek isterse:

```http
POST /api/v1/pms/push
x-api-key: slp_…

{ "complete": true,
  "stays": [{ "externalId": "8841", "status": "IN_HOUSE", "firstName": "Hans", "lastName": "Schmidt",
              "phone": "+4915123456789", "roomNumber": "214", "checkIn": "2026-12-20", "checkOut": "2026-12-27",
              "nationality": "DE" }] }
```

`status`: `RESERVED`, `IN_HOUSE`, `CHECKED_OUT`, `CANCELLED`. `complete: true` listenin oteldeki herkesi
içerdiğini söyler; listede olmayan konaklayanın çıkışı yapılır.

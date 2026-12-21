import { addDays, localClock } from '../../../common/utils/time'
import { pmsRequest } from '../http'
import { at, rowToStay } from '../pick'
import { Connector, PmsError, Stay } from '../types'

// Hazır bağlayıcısı olmayan programlar: JSON liste veren herhangi bir adres.

export const custom: Connector = {
  key: 'CUSTOM',
  name: 'Diğer PMS (JSON adresi)',
  mode: 'pull',
  description: 'Programınız konaklayan listesini bir web adresinden JSON olarak verebiliyorsa bunu kullanın.',
  fields: [
    { key: 'url', label: 'Liste adresi', type: 'url', required: true, help: '{today} ve {tomorrow} yazarsanız o günün tarihi konur.' },
    { key: 'headerName', label: 'Kimlik başlığı', type: 'text', placeholder: 'Authorization' },
    { key: 'headerValue', label: 'Kimlik değeri', type: 'password', secret: true, placeholder: 'Bearer …' },
    { key: 'listPath', label: 'Listenin yolu', type: 'text', placeholder: 'data.guests', help: 'Cevap doğrudan listeyse boş bırakın.' },
    { key: 'mapping', label: 'Alan eşlemesi', type: 'mapping', help: 'Yaygın alan adları kendiliğinden tanınır; tanınmayanı yazın.' },
  ],
  async fetch({ config, secrets, timezone }) {
    if (!config.url) throw new PmsError('Liste adresi girilmeli')
    const today = localClock(new Date(), timezone).date
    const url = String(config.url).replace(/\{today\}/g, today).replace(/\{tomorrow\}/g, addDays(today, 1))
    const header = config.headerName || (secrets.headerValue ? 'Authorization' : null)
    if (header && !/^[A-Za-z0-9-]+$/.test(header)) throw new PmsError('Kimlik başlığı geçersiz')
    const { json } = await pmsRequest(url, {
      label: 'PMS',
      headers: { Accept: 'application/json', ...(header && secrets.headerValue && { [header]: secrets.headerValue }) },
    })
    const rows = config.listPath ? at(json, config.listPath) : json
    if (!Array.isArray(rows)) throw new PmsError(config.listPath ? `Cevapta "${config.listPath}" listesi yok` : 'Cevap bir liste değil; listenin yolunu girin')
    const stays = rows.map((r) => rowToStay(r, 'IN_HOUSE', config.mapping)).filter((s): s is Stay => s !== null)
    const bad = rows.length - stays.length
    return { stays, complete: bad === 0, warnings: bad ? [`${bad} kayıtta kimlik alanı okunamadı`] : [] }
  },
}

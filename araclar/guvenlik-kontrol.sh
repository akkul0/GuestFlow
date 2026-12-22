#!/usr/bin/env bash
# Sunucunun güvenlik ayarlarını denetler. Hiçbir şifreyi ya da anahtarı ekrana yazmaz.
#   ./GuestFlow/araclar/guvenlik-kontrol.sh          yalnızca bakar
#   ./GuestFlow/araclar/guvenlik-kontrol.sh duzelt   dosya izinlerini de düzeltir
set -uo pipefail
cd "$(dirname "$(readlink -f "$0")")/../.."   # stayline-sunucu
[ -f .env ] || { echo "stayline-sunucu klasörü bulunamadı"; exit 1; }
if [ "$(id -u)" = "0" ] || id -nG | grep -qw docker; then D="docker"; else D="sudo docker"; fi

SORUN=0
iyi()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
kotu()  { printf '  \033[31m✗\033[0m %s\n' "$*"; SORUN=$((SORUN + 1)); }
uyari() { printf '  \033[33m!\033[0m %s\n' "$*"; }
oku()   { grep -E "^$1=" .env | tail -1 | cut -d= -f2- | tr -d "'\"" || true; }

echo "Ayarlar (.env)"
for a in JWT_SECRET ENCRYPTION_KEY; do
  v=$(oku $a)
  if [ -z "$v" ]; then kotu "$a boş"; elif [ ${#v} -lt 32 ]; then kotu "$a çok kısa (en az 32 karakter olmalı)"; else iyi "$a tamam"; fi
done
for a in META_APP_SECRET WA_VERIFY_TOKEN VOICE_API_SECRET; do
  v=$(oku $a)
  if [ -z "$v" ]; then uyari "$a boş (ilgili özellik kullanılmıyorsa sorun değil)"; elif [ ${#v} -lt 12 ]; then kotu "$a çok kısa"; else iyi "$a tamam"; fi
done
v=$(oku MASA_SIFRE); [ -n "$v" ] && { [ ${#v} -lt 16 ] && kotu "MASA_SIFRE çok kısa" || iyi "MASA_SIFRE tamam"; }
case "$(oku AI_PROVIDER)" in anthropic) kotu "AI_PROVIDER=anthropic: misafir mesajları yurt dışına gider" ;; *) iyi "yapay zekâ bu bilgisayarda çalışıyor" ;; esac
[ "$(oku STT_PROVIDER)" = "groq" ] && kotu "STT_PROVIDER=groq: ses kayıtları yurt dışına gider"
[ "$(oku PMS_ALLOW_PRIVATE)" = "1" ] && uyari "PMS_ALLOW_PRIVATE=1: otel yöneticisi iç ağ adresi girebilir; gerekmiyorsa silin"
for a in ANTHROPIC_API_KEY GROQ_API_KEY ELEVENLABS_API_KEY; do
  [ -n "$(oku $a)" ] && uyari "$a hâlâ duruyor; kullanılmıyorsa .env'den silin ve sitesinden iptal edin"
done

echo "Dosya izinleri"
izin() {
  [ -e "$1" ] || return 0
  local m; m=$(stat -c %a "$1")
  if [ "${m: -2}" = "00" ]; then iyi "$1 yalnızca size açık"; return; fi
  if [ "${DUZELT:-}" = "1" ]; then { [ -d "$1" ] && chmod 700 "$1"; } || chmod 600 "$1"; iyi "$1 düzeltildi"; else kotu "$1 başka kullanıcılara da açık (izin $m)"; fi
}
[ "${1:-}" = "duzelt" ] && DUZELT=1
izin .env
for f in yedek yedekler backup backups *.sql *.sql.gz *.dump; do izin "$f"; done

echo "Dışarı açık kapılar (docker)"
ACIK=$($D ps --format '{{.Names}} {{.Ports}}' | grep -E '(0\.0\.0\.0|\[::\]):' || true)
if [ -z "$ACIK" ]; then iyi "hiçbir servis bütün ağa açık değil"
else while read -r ad kapilar; do
  if echo "$ad" | grep -qE 'postgres|redis|ollama|whisper|tts'; then kotu "$ad bütün ağa açık: $kapilar"; else uyari "$ad ağa açık: $kapilar"; fi
done <<< "$ACIK"; fi

echo "Disk"
if lsblk -no TYPE,FSTYPE 2>/dev/null | grep -qE 'crypt|crypto_LUKS'; then iyi "şifreli disk var"
else uyari "disk şifreli görünmüyor: bilgisayar çalınırsa misafir verisi okunabilir"; fi

echo
[ "$SORUN" = "0" ] && echo "Sorun yok." || echo "$SORUN sorun var. İzinler için: ./GuestFlow/araclar/guvenlik-kontrol.sh duzelt"
exit 0

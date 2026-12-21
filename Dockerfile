FROM node:22-alpine
RUN apk add --no-cache openssl
WORKDIR /app

# Kilit dosyasındaki sürümler birebir kurulur (npm install her derlemede
# farklı sürüm getirebiliyordu)
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
# Tip hatası varsa derleme burada durur, eski sürüm çalışmaya devam eder
RUN DATABASE_URL=postgresql://derleme npx prisma generate \
 && npm run typecheck \
 && npm prune --omit=dev --no-audit --no-fund \
 && chown -R node:node /app

USER node
EXPOSE 8080
ENV NODE_ENV=production PORT=8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

# Önce veritabanı güncellenir (MIGRATE_DATABASE_URL varsa onunla). Güncelleme
# başarısızsa sunucu açılmaz. `exec`: kapatma sinyali doğrudan sunucuya ulaşsın
# ki işlenmekte olan mesajlar yarıda kalmasın.
CMD ["sh", "-c", "node_modules/.bin/prisma migrate deploy && exec node --import tsx src/server.ts"]

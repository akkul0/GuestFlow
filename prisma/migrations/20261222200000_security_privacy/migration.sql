-- Oturumlar: geçersiz kılma anı; iki adımlı doğrulama
ALTER TABLE "users"
  ADD COLUMN "sessionsValidFrom" TIMESTAMP(3),
  ADD COLUMN "totpSecret" TEXT,
  ADD COLUMN "totpEnabledAt" TIMESTAMP(3),
  ADD COLUMN "totpLastStep" INTEGER,
  ADD COLUMN "totpRecovery" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Yenileme jetonları artık yalnızca özet (sha256) olarak durur; açık oturumlar sürer
ALTER TABLE "refresh_tokens" ADD COLUMN "rotatedAt" TIMESTAMP(3);
UPDATE "refresh_tokens" SET "token" = encode(sha256("token"::bytea), 'hex');
CREATE INDEX "refresh_tokens_userId_idx" ON "refresh_tokens"("userId");

-- Saklama süresi taraması
CREATE INDEX "messages_createdAt_idx" ON "messages"("createdAt");
CREATE INDEX "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");

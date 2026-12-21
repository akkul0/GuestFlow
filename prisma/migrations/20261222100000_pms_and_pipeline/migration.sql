-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "pendingRequests" JSONB,
ADD COLUMN     "pendingSince" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "guests" ADD COLUMN     "pmsSource" TEXT,
ALTER COLUMN "phone" DROP NOT NULL;

-- AlterTable
ALTER TABLE "hotels" ADD COLUMN     "staffTemplateLang" TEXT DEFAULT 'tr',
ADD COLUMN     "staffTemplateName" TEXT;

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "aiHandledAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "conversationId" TEXT,
ADD COLUMN     "handledById" TEXT;

-- CreateTable
CREATE TABLE "pms_connections" (
    "id" TEXT NOT NULL,
    "hotelId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB NOT NULL DEFAULT '{}',
    "secrets" TEXT,
    "pushKeyHash" TEXT,
    "syncMinutes" INTEGER NOT NULL DEFAULT 10,
    "lastSyncAt" TIMESTAMP(3),
    "lastOkAt" TIMESTAMP(3),
    "lastStatus" TEXT,
    "lastMessage" TEXT,
    "lastResult" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pms_connections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pms_connections_hotelId_key" ON "pms_connections"("hotelId");

-- CreateIndex
CREATE UNIQUE INDEX "pms_connections_pushKeyHash_key" ON "pms_connections"("pushKeyHash");

-- CreateIndex
CREATE INDEX "conversations_hotelId_lastMessageAt_idx" ON "conversations"("hotelId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "guests_hotelId_externalId_idx" ON "guests"("hotelId", "externalId");

-- CreateIndex
CREATE INDEX "guests_hotelId_roomId_idx" ON "guests"("hotelId", "roomId");

-- CreateIndex
CREATE INDEX "orders_hotelId_createdAt_idx" ON "orders"("hotelId", "createdAt");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_handledById_fkey" FOREIGN KEY ("handledById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pms_connections" ADD CONSTRAINT "pms_connections_hotelId_fkey" FOREIGN KEY ("hotelId") REFERENCES "hotels"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Geçmişteki gelen mesajlar "ele alındı" sayılır: güncellemeden sonra yapay
-- zekâ eski sohbetlere topluca cevap yazmaya başlamasın.
UPDATE "messages" SET "aiHandledAt" = "createdAt" WHERE "direction" = 'INBOUND' AND "aiHandledAt" IS NULL;

-- Gelen ama ele alınmamış mesajlar için küçük (kısmi) indeks
CREATE INDEX "messages_unhandled_idx" ON "messages" ("createdAt") WHERE "direction" = 'INBOUND' AND "aiHandledAt" IS NULL;

ALTER TABLE "guests" ADD COLUMN "pmsStatus" TEXT;

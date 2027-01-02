-- CreateEnum
CREATE TYPE "TradeFollowUpKind" AS ENUM ('QUEST_PROGRESS', 'ACHIEVEMENT');

-- CreateEnum
CREATE TYPE "TradeFollowUpStatus" AS ENUM ('PENDING', 'DONE');

-- CreateTable
CREATE TABLE "trade_follow_ups" (
    "id" TEXT NOT NULL,
    "tradeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "TradeFollowUpKind" NOT NULL,
    "actionType" TEXT,
    "amount" INTEGER NOT NULL DEFAULT 1,
    "status" "TradeFollowUpStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trade_follow_ups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trade_follow_ups_status_createdAt_idx" ON "trade_follow_ups"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "trade_follow_ups_tradeId_userId_kind_key" ON "trade_follow_ups"("tradeId", "userId", "kind");

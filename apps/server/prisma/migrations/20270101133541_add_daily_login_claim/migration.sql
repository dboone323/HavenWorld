-- CreateTable
CREATE TABLE "daily_login_claims" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "claimDate" VARCHAR(10) NOT NULL,
    "streakDay" INTEGER NOT NULL,
    "coins" INTEGER NOT NULL,
    "gems" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_login_claims_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "daily_login_claims_userId_createdAt_idx" ON "daily_login_claims"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "daily_login_claims_userId_claimDate_key" ON "daily_login_claims"("userId", "claimDate");

-- AddForeignKey
ALTER TABLE "daily_login_claims" ADD CONSTRAINT "daily_login_claims_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable Row-Level Security consistent with the rest of the public schema
ALTER TABLE "public"."daily_login_claims" ENABLE ROW LEVEL SECURITY;

-- AlterTable
ALTER TABLE "Content" ADD COLUMN     "ingestAttempts" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "limitHit" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "InstagramLinkCode" (
    "code" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstagramLinkCode_pkey" PRIMARY KEY ("code")
);

-- CreateIndex
CREATE INDEX "InstagramLinkCode_userId_idx" ON "InstagramLinkCode"("userId");

-- CreateIndex
CREATE INDEX "Content_status_updatedAt_idx" ON "Content"("status", "updatedAt");

-- AddForeignKey
ALTER TABLE "InstagramLinkCode" ADD CONSTRAINT "InstagramLinkCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

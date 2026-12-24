-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('ACTIVE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BookingPaymentStatus" AS ENUM ('PENDING', 'PARTIAL', 'PAID');

-- CreateEnum
CREATE TYPE "BookingReceiptStatus" AS ENUM ('AUTO_OK', 'APPROVED', 'REVIEW', 'REJECTED', 'NOT_RECEIPT');

-- CreateTable
CREATE TABLE "LodgingSettings" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "pixKey" TEXT NOT NULL DEFAULT '',
    "pixHolderName" TEXT NOT NULL DEFAULT '',
    "defaultCheckIn" TEXT NOT NULL DEFAULT '14:00',
    "defaultCheckOut" TEXT NOT NULL DEFAULT '12:00',
    "botEnabled" BOOLEAN NOT NULL DEFAULT true,
    "googleEmail" TEXT,
    "googleRefreshEnc" TEXT,
    "googleCalendarId" TEXT,
    "googleSpreadsheetId" TEXT,
    "googleLastSyncAt" TIMESTAMP(3),
    "googleError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LodgingSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Room" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "dailyRate" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "capacity" INTEGER NOT NULL DEFAULT 2,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Room_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Booking" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "roomId" TEXT,
    "contactId" TEXT,
    "conversationId" TEXT,
    "guestName" TEXT NOT NULL,
    "guestPhone" TEXT NOT NULL DEFAULT '',
    "guestsCount" INTEGER NOT NULL DEFAULT 1,
    "checkInDate" DATE NOT NULL,
    "checkInTime" TEXT NOT NULL,
    "checkOutDate" DATE NOT NULL,
    "checkOutTime" TEXT NOT NULL,
    "dailyRate" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "amountPaid" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "manualPaid" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "status" "BookingStatus" NOT NULL DEFAULT 'ACTIVE',
    "paymentStatus" "BookingPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "paymentCheckedBy" TEXT,
    "notes" TEXT NOT NULL DEFAULT '',
    "createdBy" TEXT NOT NULL DEFAULT 'HUMAN',
    "updatedBy" TEXT NOT NULL DEFAULT 'HUMAN',
    "calendarDirty" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Booking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingReceipt" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "bookingId" TEXT,
    "conversationId" TEXT,
    "messageId" TEXT,
    "mediaUrl" TEXT NOT NULL,
    "mediaType" TEXT NOT NULL DEFAULT 'IMAGE',
    "fileHash" TEXT NOT NULL DEFAULT '',
    "amount" DECIMAL(10,2),
    "recipientKey" TEXT NOT NULL DEFAULT '',
    "recipientName" TEXT NOT NULL DEFAULT '',
    "payerName" TEXT NOT NULL DEFAULT '',
    "paidAt" TEXT NOT NULL DEFAULT '',
    "transactionId" TEXT NOT NULL DEFAULT '',
    "status" "BookingReceiptStatus" NOT NULL DEFAULT 'REVIEW',
    "reason" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BotMedia" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "roomId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "mediaUrl" TEXT NOT NULL,
    "mediaType" TEXT NOT NULL,
    "mimetype" TEXT NOT NULL,
    "size" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BotMedia_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LodgingSettings_tenantId_key" ON "LodgingSettings"("tenantId");

-- CreateIndex
CREATE INDEX "Room_tenantId_idx" ON "Room"("tenantId");

-- CreateIndex
CREATE INDEX "Booking_tenantId_status_checkOutDate_idx" ON "Booking"("tenantId", "status", "checkOutDate");

-- CreateIndex
CREATE INDEX "Booking_roomId_checkInDate_idx" ON "Booking"("roomId", "checkInDate");

-- CreateIndex
CREATE INDEX "Booking_conversationId_idx" ON "Booking"("conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "Booking_tenantId_number_key" ON "Booking"("tenantId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "BookingReceipt_messageId_key" ON "BookingReceipt"("messageId");

-- CreateIndex
CREATE INDEX "BookingReceipt_tenantId_status_idx" ON "BookingReceipt"("tenantId", "status");

-- CreateIndex
CREATE INDEX "BookingReceipt_bookingId_idx" ON "BookingReceipt"("bookingId");

-- CreateIndex
CREATE INDEX "BookingReceipt_tenantId_fileHash_idx" ON "BookingReceipt"("tenantId", "fileHash");

-- CreateIndex
CREATE INDEX "BookingReceipt_tenantId_transactionId_idx" ON "BookingReceipt"("tenantId", "transactionId");

-- CreateIndex
CREATE INDEX "BotMedia_tenantId_isActive_idx" ON "BotMedia"("tenantId", "isActive");

-- AddForeignKey
ALTER TABLE "LodgingSettings" ADD CONSTRAINT "LodgingSettings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Room" ADD CONSTRAINT "Room_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingReceipt" ADD CONSTRAINT "BookingReceipt_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingReceipt" ADD CONSTRAINT "BookingReceipt_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotMedia" ADD CONSTRAINT "BotMedia_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BotMedia" ADD CONSTRAINT "BotMedia_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE SET NULL ON UPDATE CASCADE;


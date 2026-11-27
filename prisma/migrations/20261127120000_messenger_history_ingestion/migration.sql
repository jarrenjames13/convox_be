-- CreateEnum
CREATE TYPE "page_sync_mode" AS ENUM ('INITIAL_BACKFILL', 'BACKFILL', 'RECONCILIATION');

-- CreateEnum
CREATE TYPE "page_sync_status" AS ENUM ('QUEUED', 'RUNNING', 'COOLDOWN', 'COMPLETED', 'PARTIAL', 'FAILED');

-- CreateEnum
CREATE TYPE "webhook_receipt_status" AS ENUM ('PENDING', 'QUEUED', 'PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED');

-- AlterTable
ALTER TABLE "facebook_pages" ADD COLUMN     "live_cutover_at" TIMESTAMPTZ(6);

-- Existing active Pages were already receiving live Messenger traffic before
-- history reconciliation existed. Treat deployment time as their cutover.
UPDATE "facebook_pages"
SET "live_cutover_at" = CURRENT_TIMESTAMP
WHERE "is_active" = true AND "live_cutover_at" IS NULL;

-- CreateTable
CREATE TABLE "page_sync_runs" (
    "id" UUID NOT NULL,
    "page_id" UUID NOT NULL,
    "mode" "page_sync_mode" NOT NULL,
    "status" "page_sync_status" NOT NULL DEFAULT 'QUEUED',
    "cutoff_at_snapshot" TIMESTAMPTZ(6),
    "conversation_cursor" TEXT,
    "current_meta_conversation_id" VARCHAR(160),
    "messages_cursor" TEXT,
    "pages_scanned" INTEGER NOT NULL DEFAULT 0,
    "conversations_scanned" INTEGER NOT NULL DEFAULT 0,
    "conversations_imported" INTEGER NOT NULL DEFAULT 0,
    "messages_imported" INTEGER NOT NULL DEFAULT 0,
    "messages_skipped" INTEGER NOT NULL DEFAULT 0,
    "has_more" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error_code" VARCHAR(120),
    "requested_by_user_id" UUID,
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "page_sync_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_conversation_syncs" (
    "page_id" UUID NOT NULL,
    "meta_conversation_id" VARCHAR(160) NOT NULL,
    "conversation_id" UUID NOT NULL,
    "meta_updated_at" TIMESTAMPTZ(6),
    "history_complete" BOOLEAN NOT NULL DEFAULT false,
    "message_count" INTEGER NOT NULL DEFAULT 0,
    "last_error_code" VARCHAR(120),
    "synced_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "page_conversation_syncs_pkey" PRIMARY KEY ("page_id","meta_conversation_id")
);

-- CreateTable
CREATE TABLE "webhook_event_receipts" (
    "id" UUID NOT NULL,
    "page_meta_id" VARCHAR(128) NOT NULL,
    "meta_message_id" VARCHAR(200) NOT NULL,
    "event_timestamp" TIMESTAMPTZ(6) NOT NULL,
    "payload" JSONB,
    "status" "webhook_receipt_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error_code" VARCHAR(120),
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhook_event_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "page_sync_runs_page_id_created_at_idx" ON "page_sync_runs"("page_id", "created_at");

-- CreateIndex
CREATE INDEX "page_sync_runs_status_created_at_idx" ON "page_sync_runs"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "page_conversation_syncs_conversation_id_key" ON "page_conversation_syncs"("conversation_id");

-- CreateIndex
CREATE INDEX "page_conversation_syncs_page_id_meta_updated_at_idx" ON "page_conversation_syncs"("page_id", "meta_updated_at");

-- CreateIndex
CREATE INDEX "webhook_event_receipts_status_created_at_idx" ON "webhook_event_receipts"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_event_receipts_page_meta_id_meta_message_id_key" ON "webhook_event_receipts"("page_meta_id", "meta_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_page_id_meta_conversation_id_key" ON "conversations"("page_id", "meta_conversation_id");

-- AddForeignKey
ALTER TABLE "page_sync_runs" ADD CONSTRAINT "page_sync_runs_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "facebook_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_conversation_syncs" ADD CONSTRAINT "page_conversation_syncs_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "facebook_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_conversation_syncs" ADD CONSTRAINT "page_conversation_syncs_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "message_send_attempts" ADD COLUMN     "media_bytes" BYTEA,
ADD COLUMN     "media_file_name" VARCHAR(255),
ADD COLUMN     "media_mime_type" VARCHAR(120),
ADD COLUMN     "media_size_bytes" INTEGER,
ADD COLUMN     "media_type" VARCHAR(16),
ADD COLUMN     "meta_attachment_id" VARCHAR(200);

-- CreateTable
CREATE TABLE "password_recovery_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" VARCHAR(128) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "used_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_recovery_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "page_quick_replies" (
    "id" UUID NOT NULL,
    "page_id" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "content" VARCHAR(2000) NOT NULL,
    "is_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_by_user_id" UUID,
    "updated_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "page_quick_replies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "password_recovery_tokens_token_hash_key" ON "password_recovery_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "password_recovery_tokens_user_id_created_at_idx" ON "password_recovery_tokens"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "password_recovery_tokens_expires_at_used_at_idx" ON "password_recovery_tokens"("expires_at", "used_at");

-- CreateIndex
CREATE INDEX "page_quick_replies_page_id_is_enabled_title_idx" ON "page_quick_replies"("page_id", "is_enabled", "title");

-- AddForeignKey
ALTER TABLE "password_recovery_tokens" ADD CONSTRAINT "password_recovery_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_quick_replies" ADD CONSTRAINT "page_quick_replies_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "facebook_pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_quick_replies" ADD CONSTRAINT "page_quick_replies_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_quick_replies" ADD CONSTRAINT "page_quick_replies_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "conversation_reply_deadlines_page_id_state_reply_deadline_at_id" RENAME TO "conversation_reply_deadlines_page_id_state_reply_deadline_a_idx";

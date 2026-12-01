CREATE TYPE "message_send_attempt_status" AS ENUM (
  'PENDING',
  'SENDING',
  'SENT',
  'FAILED',
  'UNKNOWN'
);

CREATE TABLE "message_send_attempts" (
  "id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "actor_id" UUID NOT NULL,
  "request_id" UUID NOT NULL,
  "content" TEXT NOT NULL,
  "status" "message_send_attempt_status" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lease_version" INTEGER NOT NULL DEFAULT 0,
  "error_code" VARCHAR(120),
  "meta_message_id" VARCHAR(200),
  "message_id" UUID,
  "sent_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "message_send_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "message_send_attempts_attempts_check" CHECK ("attempts" >= 0),
  CONSTRAINT "message_send_attempts_lease_version_check" CHECK ("lease_version" >= 0)
);

CREATE UNIQUE INDEX "message_send_attempts_meta_message_id_key"
  ON "message_send_attempts"("meta_message_id");
CREATE UNIQUE INDEX "message_send_attempts_message_id_key"
  ON "message_send_attempts"("message_id");
CREATE UNIQUE INDEX "message_send_attempts_conversation_id_actor_id_request_id_key"
  ON "message_send_attempts"("conversation_id", "actor_id", "request_id");
CREATE INDEX "message_send_attempts_status_created_at_idx"
  ON "message_send_attempts"("status", "created_at");
CREATE INDEX "message_send_attempts_conversation_id_created_at_idx"
  ON "message_send_attempts"("conversation_id", "created_at");

ALTER TABLE "message_send_attempts"
  ADD CONSTRAINT "message_send_attempts_conversation_id_fkey"
    FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "message_send_attempts_actor_id_fkey"
    FOREIGN KEY ("actor_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "message_send_attempts_message_id_fkey"
    FOREIGN KEY ("message_id") REFERENCES "messages"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

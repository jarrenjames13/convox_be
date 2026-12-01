ALTER TABLE "conversations"
  ADD COLUMN "last_inbound_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_human_reply_at" TIMESTAMPTZ(6);

UPDATE "conversations" AS c
SET "last_inbound_at" = (
  SELECT MAX(m."sent_at")
  FROM "messages" AS m
  JOIN "facebook_pages" AS p ON p."id" = c."page_id"
  WHERE m."conversation_id" = c."id"
    AND m."direction" = 'INBOUND'
    AND (p."cutoff_at" IS NULL OR m."sent_at" >= p."cutoff_at")
);

UPDATE "conversations" AS c
SET "last_human_reply_at" = (
  SELECT MAX(m."sent_at")
  FROM "messages" AS m
  JOIN "facebook_pages" AS p ON p."id" = c."page_id"
  WHERE m."conversation_id" = c."id"
    AND m."direction" = 'OUTBOUND'
    AND m."sender_type" IN ('AGENT', 'PAGE')
    AND (p."cutoff_at" IS NULL OR m."sent_at" >= p."cutoff_at")
);

CREATE INDEX "conversations_page_id_status_last_inbound_at_idx"
  ON "conversations"("page_id", "status", "last_inbound_at");

CREATE TABLE "conversation_read_markers" (
  "conversation_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "last_read_message_id" UUID,
  "last_read_message_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "conversation_read_markers_pkey" PRIMARY KEY ("conversation_id", "user_id")
);

CREATE INDEX "conversation_read_markers_user_id_updated_at_idx"
  ON "conversation_read_markers"("user_id", "updated_at");

ALTER TABLE "conversation_read_markers"
  ADD CONSTRAINT "conversation_read_markers_conversation_id_fkey"
    FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "conversation_read_markers_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "agent_inbox_preferences" (
  "agent_id" UUID NOT NULL,
  "selected_page_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "agent_inbox_preferences_pkey" PRIMARY KEY ("agent_id")
);

ALTER TABLE "agent_inbox_preferences"
  ADD CONSTRAINT "agent_inbox_preferences_agent_id_fkey"
    FOREIGN KEY ("agent_id") REFERENCES "agent_profiles"("user_id")
    ON DELETE CASCADE ON UPDATE CASCADE;

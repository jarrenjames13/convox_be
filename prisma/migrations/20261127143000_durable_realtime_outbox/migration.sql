CREATE TABLE "realtime_event_outbox" (
  "id" BIGSERIAL NOT NULL,
  "event_name" VARCHAR(80) NOT NULL,
  "conversation_id" UUID,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "realtime_event_outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "realtime_event_outbox_created_at_idx"
  ON "realtime_event_outbox"("created_at");

CREATE INDEX "realtime_event_outbox_conversation_id_created_at_idx"
  ON "realtime_event_outbox"("conversation_id", "created_at");

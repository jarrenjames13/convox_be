CREATE TYPE "reply_deadline_state" AS ENUM (
  'ACTIVE',
  'OVERDUE',
  'HANDED_OFF',
  'COMPLETED',
  'CANCELLED'
);

ALTER TABLE "conversations"
  ADD COLUMN "assignment_version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "conversation_assignments"
  ADD COLUMN "reply_wait_started_at" TIMESTAMPTZ(6),
  ADD COLUMN "reply_deadline_at" TIMESTAMPTZ(6),
  ADD COLUMN "reply_handoff_at" TIMESTAMPTZ(6),
  ADD COLUMN "reply_timeout_hours" INTEGER,
  ADD COLUMN "assignment_version" INTEGER;

CREATE TABLE "conversation_reply_deadlines" (
  "id" UUID NOT NULL,
  "conversation_id" UUID NOT NULL,
  "page_id" UUID NOT NULL,
  "current_owner_agent_id" UUID NOT NULL,
  "assignment_version" INTEGER NOT NULL,
  "reply_wait_started_at" TIMESTAMPTZ(6) NOT NULL,
  "reply_deadline_at" TIMESTAMPTZ(6) NOT NULL,
  "reply_timeout_hours" INTEGER NOT NULL,
  "state" "reply_deadline_state" NOT NULL DEFAULT 'ACTIVE',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "actual_handoff_at" TIMESTAMPTZ(6),
  "completed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "conversation_reply_deadlines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "conversation_reply_deadlines_timeout_hours_check"
    CHECK ("reply_timeout_hours" BETWEEN 1 AND 168),
  CONSTRAINT "conversation_reply_deadlines_attempts_check"
    CHECK ("attempts" >= 0)
);

CREATE INDEX "conversation_reply_deadlines_state_reply_deadline_at_idx"
  ON "conversation_reply_deadlines"("state", "reply_deadline_at");
CREATE INDEX "conversation_reply_deadlines_page_id_state_reply_deadline_at_idx"
  ON "conversation_reply_deadlines"("page_id", "state", "reply_deadline_at");
CREATE INDEX "conversation_reply_deadlines_conversation_id_created_at_idx"
  ON "conversation_reply_deadlines"("conversation_id", "created_at");

-- A single unanswered period may be active, overdue, or handed off awaiting a reply.
CREATE UNIQUE INDEX "conversation_reply_deadlines_one_open_unique"
  ON "conversation_reply_deadlines"("conversation_id")
  WHERE "state" IN ('ACTIVE', 'OVERDUE', 'HANDED_OFF');

ALTER TABLE "conversation_reply_deadlines"
  ADD CONSTRAINT "conversation_reply_deadlines_conversation_id_fkey"
    FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "conversation_reply_deadlines_page_id_fkey"
    FOREIGN KEY ("page_id") REFERENCES "facebook_pages"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "conversation_reply_deadlines_current_owner_agent_id_fkey"
    FOREIGN KEY ("current_owner_agent_id") REFERENCES "users"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

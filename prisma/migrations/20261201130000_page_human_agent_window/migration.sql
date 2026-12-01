ALTER TABLE "facebook_pages"
  ADD COLUMN "human_agent_enabled" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE "message_send_attempts"
  ADD COLUMN "human_agent_confirmed" BOOLEAN NOT NULL DEFAULT FALSE;

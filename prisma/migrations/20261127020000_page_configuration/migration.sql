CREATE TYPE "page_connection_status" AS ENUM (
  'UNCONFIGURED',
  'UNCHECKED',
  'HEALTHY',
  'UNHEALTHY'
);

CREATE TABLE "page_credentials" (
  "secret_ref" VARCHAR(128) NOT NULL,
  "encrypted_token" TEXT NOT NULL,
  "nonce" VARCHAR(32) NOT NULL,
  "auth_tag" VARCHAR(32) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "page_credentials_pkey" PRIMARY KEY ("secret_ref")
);

ALTER TABLE "facebook_pages"
  ADD COLUMN "credential_ref" VARCHAR(128),
  ADD COLUMN "conversation_start_date" DATE,
  ADD COLUMN "time_zone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Manila',
  ADD COLUMN "cutoff_at" TIMESTAMPTZ(6),
  ADD COLUMN "connection_status" "page_connection_status" NOT NULL DEFAULT 'UNCHECKED',
  ADD COLUMN "last_connection_check_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_sync_at" TIMESTAMPTZ(6),
  ADD COLUMN "backfill_pending" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX "facebook_pages_credential_ref_key"
  ON "facebook_pages"("credential_ref");

ALTER TABLE "facebook_pages"
  ADD CONSTRAINT "facebook_pages_credential_ref_fkey"
  FOREIGN KEY ("credential_ref") REFERENCES "page_credentials"("secret_ref")
  ON DELETE SET NULL ON UPDATE CASCADE;

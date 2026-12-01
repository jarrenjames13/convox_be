ALTER TABLE "page_credentials"
  ADD COLUMN "key_id" VARCHAR(64) NOT NULL DEFAULT 'legacy';

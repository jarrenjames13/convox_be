ALTER TABLE "users"
  ADD COLUMN "deleted_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_activity_at" TIMESTAMPTZ(6);
UPDATE "users" SET "last_activity_at" = "last_login_at" WHERE "last_login_at" IS NOT NULL;

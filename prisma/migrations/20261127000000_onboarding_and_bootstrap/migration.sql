CREATE EXTENSION IF NOT EXISTS "citext";

ALTER TABLE "users"
  ADD COLUMN "username" VARCHAR(64),
  ADD COLUMN "preferred_name" VARCHAR(160),
  ADD COLUMN "must_change_password" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "onboarding_completed_at" TIMESTAMPTZ(6),
  ADD COLUMN "session_version" INTEGER NOT NULL DEFAULT 0,
  ALTER COLUMN "email" DROP NOT NULL,
  ALTER COLUMN "full_name" DROP NOT NULL;

UPDATE "users"
SET "username" =
  COALESCE(NULLIF(left(regexp_replace(lower(split_part("email", '@', 1)), '[^a-z0-9._-]', '', 'g'), 48), ''), 'user')
  || '-' || left(replace("id"::text, '-', ''), 8),
  "onboarding_completed_at" = "created_at";

ALTER TABLE "users" ALTER COLUMN "username" SET NOT NULL;
ALTER TABLE "users" ALTER COLUMN "username" TYPE CITEXT USING "username"::citext;
ALTER TABLE "users" ALTER COLUMN "email" TYPE CITEXT USING "email"::citext;

CREATE UNIQUE INDEX "users_username_key" ON "users"("username");

CREATE TABLE "setup_state" (
  "id" VARCHAR(20) NOT NULL,
  "completed_at" TIMESTAMPTZ(6),
  CONSTRAINT "setup_state_pkey" PRIMARY KEY ("id")
);

INSERT INTO "setup_state" ("id", "completed_at")
VALUES (
  'primary',
  CASE WHEN EXISTS (SELECT 1 FROM "users" WHERE "role" = 'SUPER_ADMIN')
    THEN CURRENT_TIMESTAMP
    ELSE NULL
  END
);

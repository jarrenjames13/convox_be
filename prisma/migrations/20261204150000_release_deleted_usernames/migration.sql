ALTER TABLE "users" ADD COLUMN "deleted_username" TEXT;

-- Colons are outside Convox's username validation, so these internal names
-- cannot be chosen through account creation.
UPDATE "users"
SET "deleted_username" = "username"::text,
    "full_name" = CASE
        WHEN NULLIF(BTRIM("full_name"), '') IS NULL THEN "username"::text
        ELSE "full_name"
    END,
    "username" = 'deleted:' || "id"::text
WHERE "deleted_at" IS NOT NULL;

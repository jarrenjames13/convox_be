ALTER TABLE "users"
  ADD COLUMN "first_name" VARCHAR(160),
  ADD COLUMN "last_name" VARCHAR(160);

UPDATE "users"
SET
  "first_name" = NULLIF((regexp_split_to_array(BTRIM("full_name"), E'\\s+'))[1], ''),
  "last_name" = NULLIF(regexp_replace(BTRIM("full_name"), E'^\\S+\\s*', ''), '')
WHERE "full_name" IS NOT NULL
  AND BTRIM("full_name") <> '';

CREATE TABLE "facebook_identities" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "app_id" VARCHAR(64) NOT NULL,
  "provider_user_id" VARCHAR(128) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "facebook_identities_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "facebook_identities_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "facebook_identities_app_id_provider_user_id_key"
  ON "facebook_identities"("app_id", "provider_user_id");
CREATE UNIQUE INDEX "facebook_identities_user_id_app_id_key"
  ON "facebook_identities"("user_id", "app_id");

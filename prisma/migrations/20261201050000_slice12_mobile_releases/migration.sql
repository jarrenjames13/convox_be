CREATE TYPE "mobile_platform" AS ENUM ('ANDROID');
CREATE TYPE "mobile_release_channel" AS ENUM ('PREVIEW', 'PRODUCTION');
CREATE TYPE "mobile_release_status" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');
CREATE TYPE "mobile_release_verification_state" AS ENUM ('UNVERIFIED', 'VERIFIED_MANUAL');

CREATE TABLE "mobile_releases" (
    "id" UUID NOT NULL,
    "platform" "mobile_platform" NOT NULL,
    "channel" "mobile_release_channel" NOT NULL,
    "version" VARCHAR(64) NOT NULL,
    "build_number" INTEGER NOT NULL,
    "release_notes" TEXT NOT NULL DEFAULT '',
    "minimum_os_version" VARCHAR(64),
    "package_name" VARCHAR(255) NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "signing_certificate_sha256" CHAR(64) NOT NULL,
    "external_url" TEXT NOT NULL,
    "status" "mobile_release_status" NOT NULL DEFAULT 'DRAFT',
    "verification_state" "mobile_release_verification_state" NOT NULL DEFAULT 'UNVERIFIED',
    "external_access_verified" BOOLEAN NOT NULL DEFAULT false,
    "verified_at" TIMESTAMPTZ(6),
    "verified_by_user_id" UUID,
    "published_at" TIMESTAMPTZ(6),
    "published_by_user_id" UUID,
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "mobile_releases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mobile_releases_platform_channel_build_number_key"
    ON "mobile_releases"("platform", "channel", "build_number");
CREATE INDEX "mobile_releases_platform_channel_status_build_number_idx"
    ON "mobile_releases"("platform", "channel", "status", "build_number");

ALTER TABLE "mobile_releases"
    ADD CONSTRAINT "mobile_releases_verified_by_user_id_fkey"
    FOREIGN KEY ("verified_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "mobile_releases"
    ADD CONSTRAINT "mobile_releases_published_by_user_id_fkey"
    FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "mobile_releases"
    ADD CONSTRAINT "mobile_releases_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "mobile_update_policies" (
    "platform" "mobile_platform" NOT NULL,
    "channel" "mobile_release_channel" NOT NULL,
    "minimum_supported_build" INTEGER,
    "minimum_release_id" UUID,
    "reason" VARCHAR(500),
    "changed_by_user_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "mobile_update_policies_pkey" PRIMARY KEY ("platform", "channel")
);

ALTER TABLE "mobile_update_policies"
    ADD CONSTRAINT "mobile_update_policies_minimum_release_id_fkey"
    FOREIGN KEY ("minimum_release_id") REFERENCES "mobile_releases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "mobile_update_policies"
    ADD CONSTRAINT "mobile_update_policies_changed_by_user_id_fkey"
    FOREIGN KEY ("changed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "page_quick_replies" DROP CONSTRAINT "page_quick_replies_page_id_fkey";
ALTER TABLE "page_quick_replies" ALTER COLUMN "page_id" DROP NOT NULL;
ALTER TABLE "page_quick_replies" ADD CONSTRAINT "page_quick_replies_page_id_fkey"
  FOREIGN KEY ("page_id") REFERENCES "facebook_pages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

DROP INDEX "page_quick_replies_page_id_is_enabled_title_idx";
CREATE INDEX "page_quick_replies_is_enabled_title_idx" ON "page_quick_replies"("is_enabled", "title");

ALTER TABLE "messages" ADD COLUMN "reply_classification" JSONB;

-- Preserve previously confirmed external replies while moving classification
-- to its own auditable field. The original metadata remains intact.
UPDATE "messages"
SET "reply_classification" = jsonb_build_object(
  'replyOrigin', 'human',
  'classificationSource', 'agent',
  'classificationReasons', jsonb_build_array('LEGACY_CONFIRMATION'),
  'classifiedAt', "updated_at"
)
WHERE "sender_type" = 'PAGE'
  AND "metadata" @> '{"convoxHumanReplyConfirmed": true}'::jsonb;

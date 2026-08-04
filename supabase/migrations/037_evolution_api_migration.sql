-- supabase/migrations/037_evolution_api_migration.sql

-- ============================================================
-- WHATSAPP_CONFIG → Evolution API credentials
-- ============================================================
ALTER TABLE whatsapp_config
  DROP COLUMN IF EXISTS waba_id,
  DROP COLUMN IF EXISTS verify_token,
  DROP COLUMN IF EXISTS registered_at,
  DROP COLUMN IF EXISTS subscribed_apps_at,
  DROP COLUMN IF EXISTS last_registration_error;

ALTER TABLE whatsapp_config
  RENAME COLUMN phone_number_id TO instance_name;

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS base_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS webhook_secret TEXT NOT NULL DEFAULT encode(gen_random_bytes(24), 'hex');

ALTER TABLE whatsapp_config
  ALTER COLUMN base_url DROP DEFAULT,
  ALTER COLUMN webhook_secret DROP DEFAULT;

-- ============================================================
-- MESSAGE_TEMPLATES → drop Meta-approval-only columns
-- ============================================================
ALTER TABLE message_templates
  DROP COLUMN IF EXISTS meta_template_id,
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS rejection_reason,
  DROP COLUMN IF EXISTS quality_score,
  DROP COLUMN IF EXISTS submission_error,
  DROP COLUMN IF EXISTS last_submitted_at,
  DROP COLUMN IF EXISTS header_handle,
  DROP COLUMN IF EXISTS buttons;

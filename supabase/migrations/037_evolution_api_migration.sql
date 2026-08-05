-- supabase/migrations/037_evolution_api_migration.sql

-- ============================================================
-- 037_evolution_api_migration.sql — swap Meta Cloud API for
-- Evolution API as the WhatsApp transport
--
-- Why this exists:
--   wacrm is moving off the Meta WhatsApp Cloud API (webhook-based,
--   requires phone_number_id / waba_id + app-review-gated template
--   approval) onto a self-hosted Evolution API instance. Evolution
--   is addressed by an `instance_name` + `base_url` (the server
--   URL), and it authenticates outbound webhook deliveries to us
--   with a shared secret rather than Meta's app-secret HMAC scheme —
--   hence the new `base_url` and `webhook_secret` columns on
--   whatsapp_config.
--
--   The Meta-only registration-tracking columns (waba_id,
--   verify_token, registered_at, subscribed_apps_at,
--   last_registration_error on whatsapp_config; meta_template_id,
--   status, rejection_reason, quality_score, submission_error,
--   last_submitted_at, header_handle, buttons on message_templates)
--   have no Evolution API equivalent — Evolution has no server-side
--   template approval workflow — so they are dropped rather than
--   left as dead columns.
-- ============================================================

-- Defensive: gen_random_bytes() (used below for webhook_secret) is a
-- pgcrypto function, unlike gen_random_uuid() which is a native
-- Postgres 13+ builtin. No prior migration in this repo enables
-- pgcrypto explicitly; guard here so this resolves on a fresh
-- Postgres instance regardless of what extensions happen to already
-- be installed.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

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

-- The pre-existing UNIQUE(phone_number_id) constraint (migration 013,
-- named whatsapp_config_phone_number_id_key) survives this rename and
-- now enforces global uniqueness on instance_name — intentional: a
-- single Evolution API instance name must not be claimed by two
-- accounts on this deployment.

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

-- ============================================================
-- SAFETY: force every pre-existing row into 'disconnected'
-- ============================================================
-- Any account that had a working Meta connection before this
-- migration now has instance_name = the old Meta phone-number-id
-- string, access_token = the encrypted Meta token, and base_url = ''
-- (just backfilled above with a default of ''). None of that is a
-- valid Evolution API connection, but `status` was left untouched by
-- the rename above — so without this, Settings would keep claiming
-- "connected" while every real send/webhook silently fails against an
-- empty base URL / wrong instance name / wrong token.
--
-- We deliberately do NOT null out instance_name/access_token/base_url
-- themselves (instance_name is NOT NULL + UNIQUE, access_token is NOT
-- NULL) — forcing status to 'disconnected' alone is sufficient to make
-- the UI honest and prompt the user to re-save real Evolution
-- credentials.
UPDATE whatsapp_config SET status = 'disconnected' WHERE status <> 'disconnected';

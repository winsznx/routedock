-- ─── Verified providers: sensitive fields require re-verification ──────────
--
-- Migration 009 guarded only `providers.verified`. A non-admin role could
-- still rewrite `payee`, `base_url`, `network` or `manifest` on an already
-- verified row and carry the operator's badge to a new origin, payee or
-- network.
--
-- This migration replaces `providers_guard_verified` (the trigger from 009 is
-- unchanged) with one that also protects the identity/configuration of a
-- verified provider:
--   * a non-admin INSERT with verified = true raises insufficient_privilege;
--   * a non-admin UPDATE that changes `verified` raises insufficient_privilege;
--   * a non-admin UPDATE of a verified row that changes `base_url`, `payee`,
--     `network`, `manifest` or `manifest_digest` resets `verified` to false.
--     The change itself succeeds, but the row drops back to unverified so an
--     operator must review and re-verify it. This keeps legitimate key/URL
--     rotations possible through the unverified -> re-verify flow.
--   * an admin (member of routedock_admin, or a superuser) may change any
--     column and keeps verification.
--
-- Refreshing non-identity fields on a verified row (`last_seen_at`, `name`,
-- `description`, `tags`, `categories`, `modes`) still succeeds and keeps
-- `verified = true`.

CREATE OR REPLACE FUNCTION providers_guard_verified()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF pg_has_role(current_user, 'routedock_admin', 'MEMBER') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.verified IS TRUE THEN
      RAISE EXCEPTION 'providers.verified can only be set by an admin role'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: a non-admin may never flip the verified flag itself.
  IF NEW.verified IS DISTINCT FROM OLD.verified THEN
    RAISE EXCEPTION 'providers.verified can only be changed by an admin role'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Changing what an operator vouched for drops the badge. The caller can
  -- then ask an operator to re-verify the updated identity.
  IF OLD.verified IS TRUE AND (
    NEW.base_url IS DISTINCT FROM OLD.base_url OR
    NEW.payee IS DISTINCT FROM OLD.payee OR
    NEW.network IS DISTINCT FROM OLD.network OR
    NEW.manifest IS DISTINCT FROM OLD.manifest OR
    NEW.manifest_digest IS DISTINCT FROM OLD.manifest_digest
  ) THEN
    NEW.verified := false;
  END IF;

  RETURN NEW;
END
$$;

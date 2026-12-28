-- ─── Verified provider trust-anchor invalidation ───────────────────────────
--
-- A verification decision binds an operator to a provider's origin, payee and
-- network. A service-role update that changes any of those values (or the signed
-- manifest/digest) is allowed, but must not carry the old verification decision
-- forward. The trigger clears verified so an operator must review and re-verify.
--
-- Keep migration 009 immutable: it has already been applied in deployed DBs.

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
  ELSE
    IF NEW.verified IS DISTINCT FROM OLD.verified THEN
      RAISE EXCEPTION 'providers.verified can only be changed by an admin role'
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF OLD.verified IS TRUE AND (
      NEW.base_url IS DISTINCT FROM OLD.base_url OR
      NEW.payee IS DISTINCT FROM OLD.payee OR
      NEW.network IS DISTINCT FROM OLD.network OR
      NEW.manifest IS DISTINCT FROM OLD.manifest OR
      NEW.manifest_digest IS DISTINCT FROM OLD.manifest_digest
    ) THEN
      NEW.verified := false;
    END IF;
  END IF;

  RETURN NEW;
END
$$;

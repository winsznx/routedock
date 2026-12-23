-- pgTAP test for migrations 009 and 010 (provider verification guards).
-- Run with scripts/check-pgtap.sh (or `supabase test db`).
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(30);

-- The provider apps connect with the service key, i.e. as service_role.
GRANT ALL ON providers TO service_role;

-- Seed (as the migration/admin user): an old row, unverified.
INSERT INTO providers (name, base_url, modes, payee, manifest, first_registered_at, last_seen_at)
VALUES ('p', 'https://p.test', ARRAY['x402'], 'GPAYEE', '{"v":1}'::jsonb,
        '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');

-- 1-3: the admin role can flip the flag both ways.
SELECT lives_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p.test'$$,
  'admin can set verified = true');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p.test'), true,
  'admin-set verified is true');
SELECT lives_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p.test'$$,
  'admin can keep verified = true');
SELECT lives_ok(
  $$UPDATE providers SET verified = false WHERE base_url = 'https://p.test'$$,
  'admin can set verified = false');

SET LOCAL ROLE service_role;

-- 5: re-registration the way registerProvider does it (no verified in the payload).
SELECT lives_ok(
  $$INSERT INTO providers (name, base_url, modes, payee, manifest, manifest_digest, last_seen_at)
    VALUES ('p2', 'https://p.test', ARRAY['x402'], 'GPAYEE', '{"v":1}'::jsonb, 'abc', '2030-01-01T00:00:00Z')
    ON CONFLICT (base_url) DO UPDATE SET
      name = EXCLUDED.name, manifest_digest = EXCLUDED.manifest_digest,
      last_seen_at = EXCLUDED.last_seen_at$$,
  'service role can re-register without touching verified');

-- 6-7: the service role cannot set verified, by update or by insert.
SELECT throws_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p.test'$$,
  '42501', NULL, 'service role cannot set verified via update');
SELECT throws_ok(
  $$INSERT INTO providers (name, base_url, modes, payee, manifest, verified)
    VALUES ('x', 'https://x.test', ARRAY['x402'], 'GPAYEE', '{}'::jsonb, true)$$,
  '42501', NULL, 'service role cannot insert a verified row');

-- 8: a plain insert takes the column default and stays unverified.
INSERT INTO providers (name, base_url, modes, payee, manifest)
VALUES ('y', 'https://y.test', ARRAY['x402'], 'GPAYEE', '{}'::jsonb);

-- 9-11: non-identity fields on a verified row can still be refreshed.
RESET ROLE;
UPDATE providers SET verified = true WHERE base_url = 'https://p.test';
SET LOCAL ROLE service_role;

SELECT lives_ok(
  $$UPDATE providers SET name = 'p renamed', description = 'desc', tags = ARRAY['t'],
      last_seen_at = '2031-01-01T00:00:00Z'
    WHERE base_url = 'https://p.test'$$,
  'service role can refresh name/description/tags/last_seen_at on a verified row');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p.test'), true,
  'refreshing non-identity fields keeps verified = true');

-- 12-13: changing payee on a verified row succeeds but drops verification.
SELECT lives_ok(
  $$UPDATE providers SET payee = 'GATTACKER', manifest = '{"payee":"GATTACKER"}'::jsonb
    WHERE base_url = 'https://p.test'$$,
  'service role can change payee on a verified row');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p.test'), false,
  'changing payee on a verified row resets verified to false');

-- 14-16: base_url change on a verified row drops verification.
RESET ROLE;
UPDATE providers SET verified = true WHERE base_url = 'https://p.test';
SET LOCAL ROLE service_role;

SELECT lives_ok(
  $$UPDATE providers SET base_url = 'https://p2.test', manifest = '{"base_url":"https://p2.test"}'::jsonb
    WHERE base_url = 'https://p.test'$$,
  'service role can change base_url on a verified row');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p2.test'), false,
  'changing base_url on a verified row resets verified to false');
SELECT is((SELECT count(*)::int FROM providers WHERE base_url = 'https://p.test'), 0,
  'the old base_url is gone after the rename');

-- 17-19: network change on a verified row drops verification.
RESET ROLE;
UPDATE providers SET verified = true WHERE base_url = 'https://p2.test';
SET LOCAL ROLE service_role;

SELECT lives_ok(
  $$UPDATE providers SET network = 'mainnet' WHERE base_url = 'https://p2.test'$$,
  'service role can change network on a verified row');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p2.test'), false,
  'changing network on a verified row resets verified to false');
SELECT is((SELECT network FROM providers WHERE base_url = 'https://p2.test'), 'mainnet',
  'the network change itself is kept');

-- 20-21: a manifest-only change on a verified row also drops verification.
RESET ROLE;
UPDATE providers SET verified = true WHERE base_url = 'https://p2.test';
SET LOCAL ROLE service_role;

SELECT lives_ok(
  $$UPDATE providers SET manifest = '{"v":2,"payee":"GATTACKER"}'::jsonb
    WHERE base_url = 'https://p2.test'$$,
  'service role can change manifest on a verified row');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p2.test'), false,
  'changing manifest on a verified row resets verified to false');

-- 22-23: changing an identity field on an UNVERIFIED row is allowed and
-- stays unverified (legitimate flow).
SELECT lives_ok(
  $$UPDATE providers SET payee = 'GNEW' WHERE base_url = 'https://y.test'$$,
  'service role can change payee on an unverified row');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://y.test'), false,
  'an unverified row stays unverified after an identity change');

-- 24-25: non-admin cannot flip verified back on after the reset.
SELECT throws_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p2.test'$$,
  '42501', NULL, 'service role cannot re-verify a row it changed');

-- 26-28: an admin can re-verify the updated identity, and can change
-- sensitive columns on a verified row without losing verification.
RESET ROLE;
SELECT lives_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p2.test'$$,
  'admin can re-verify the updated identity');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p2.test'), true,
  're-verification sets verified = true');
SELECT lives_ok(
  $$UPDATE providers SET payee = 'GADMINREVIEWED', network = 'testnet'
    WHERE base_url = 'https://p2.test'$$,
  'admin can change sensitive columns on a verified row');

SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p2.test'), true,
  'admin changes to sensitive columns keep verified = true');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://y.test'), false,
  'new rows default to unverified');
SELECT is((SELECT first_registered_at FROM providers WHERE base_url = 'https://p2.test'),
  '2020-01-01T00:00:00Z'::timestamptz, 'first_registered_at does not change on re-registration');
SELECT is((SELECT last_seen_at FROM providers WHERE base_url = 'https://p2.test'),
  '2031-01-01T00:00:00Z'::timestamptz, 'last_seen_at is updated on re-registration');
SELECT is((SELECT registered_at FROM providers WHERE base_url = 'https://p2.test'),
  '2020-01-01T00:00:00Z'::timestamptz, 'registered_at aliases first_registered_at');

SELECT * FROM finish();
ROLLBACK;

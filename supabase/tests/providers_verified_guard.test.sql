-- pgTAP coverage for the verified-provider trust anchor (migrations 009 + 011).
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(25);

-- The provider apps connect with the service key, i.e. as service_role.
GRANT ALL ON providers TO service_role;

-- Seed (as the migration/admin user): an old row, unverified, plus verified
-- rows for each trust-anchor invalidation case.
INSERT INTO providers (name, base_url, modes, payee, manifest, first_registered_at, last_seen_at)
VALUES ('p', 'https://p.test', ARRAY['x402'], 'GPAYEE', '{}'::jsonb,
        '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');

INSERT INTO providers (name, base_url, modes, payee, manifest, manifest_digest, verified)
VALUES
  ('metadata', 'https://metadata.test', ARRAY['x402'], 'GMETADATA', '{}'::jsonb, 'same', true),
  ('payee', 'https://payee.test', ARRAY['x402'], 'GPAYEEOLD', '{}'::jsonb, 'payee-old', true),
  ('origin', 'https://origin.test', ARRAY['x402'], 'GORIGIN', '{}'::jsonb, 'origin-old', true),
  ('network', 'https://network.test', ARRAY['x402'], 'GNETWORK', '{}'::jsonb, 'network-old', true),
  ('manifest', 'https://manifest.test', ARRAY['x402'], 'GMANIFEST', '{}'::jsonb, 'manifest-old', true),
  ('upsert', 'https://upsert.test', ARRAY['x402'], 'GUPOLD', '{}'::jsonb, 'upsert-old', true);

-- 1-2: the admin role can flip the flag both ways (#764 / #770).
SELECT lives_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p.test'$$,
  'admin can set verified = true');
SELECT lives_ok(
  $$UPDATE providers SET verified = false WHERE base_url = 'https://p.test'$$,
  'admin can set verified = false');

SET LOCAL ROLE service_role;

-- 3: re-registration the way registerProvider does it (no verified in the payload).
SELECT lives_ok(
  $$INSERT INTO providers (name, base_url, modes, payee, manifest, manifest_digest, last_seen_at)
    VALUES ('p2', 'https://p.test', ARRAY['x402'], 'GPAYEE', '{}'::jsonb, 'abc', '2030-01-01T00:00:00Z')
    ON CONFLICT (base_url) DO UPDATE SET
      name = EXCLUDED.name, manifest_digest = EXCLUDED.manifest_digest,
      last_seen_at = EXCLUDED.last_seen_at$$,
  'service role can re-register without touching verified');

-- 4-6: the service role cannot set verified, by update or by insert.
SELECT throws_ok(
  $$UPDATE providers SET verified = true WHERE base_url = 'https://p.test'$$,
  '42501', NULL, 'service role cannot set verified via update');
SELECT throws_ok(
  $q$UPDATE providers SET verified = false WHERE base_url = 'https://metadata.test'$q$,
  '42501', NULL, 'service role cannot clear verified directly via update');
SELECT throws_ok(
  $$INSERT INTO providers (name, base_url, modes, payee, manifest, verified)
    VALUES ('x', 'https://x.test', ARRAY['x402'], 'GPAYEE', '{}'::jsonb, true)$$,
  '42501', NULL, 'service role cannot insert a verified row');

-- Plain insert takes the column default.
INSERT INTO providers (name, base_url, modes, payee, manifest)
VALUES ('y', 'https://y.test', ARRAY['x402'], 'GPAYEE', '{}'::jsonb);

-- 7-8: descriptive metadata refresh preserves verification.
SELECT lives_ok(
  $q$UPDATE providers SET name = 'metadata refreshed', description = 'updated description',
      tags = ARRAY['updated'], last_seen_at = NOW()
    WHERE base_url = 'https://metadata.test'$q$,
  'service role can refresh descriptive metadata on a verified provider');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://metadata.test'),
  true, 'descriptive metadata refresh keeps verification');

-- 9-16: changing payee, base_url, network, or manifest clears verification (#807).
SELECT lives_ok(
  $q$UPDATE providers SET payee = 'GPAYEENEW' WHERE base_url = 'https://payee.test'$q$,
  'service role can rotate a provider payee');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://payee.test'),
  false, 'payee change clears verification');

SELECT lives_ok(
  $q$UPDATE providers SET base_url = 'https://new-origin.test' WHERE base_url = 'https://origin.test'$q$,
  'service role can change a provider origin');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://new-origin.test'),
  false, 'base_url change clears verification');

SELECT lives_ok(
  $q$UPDATE providers SET network = 'mainnet' WHERE base_url = 'https://network.test'$q$,
  'service role can change a provider network');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://network.test'),
  false, 'network change clears verification');

SELECT lives_ok(
  $q$UPDATE providers SET manifest = '{"payee":"GROTATED"}'::jsonb,
      manifest_digest = 'manifest-new'
    WHERE base_url = 'https://manifest.test'$q$,
  'service role can refresh a provider manifest');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://manifest.test'),
  false, 'manifest or digest change clears verification');

-- 17-18: payee change on a verified row via the registerProvider ON CONFLICT upsert path.
SELECT lives_ok(
  $q$INSERT INTO providers (name, base_url, modes, payee, manifest, manifest_digest, last_seen_at)
    VALUES ('upsert', 'https://upsert.test', ARRAY['x402'], 'GUPNEW', '{}'::jsonb, 'upsert-new', '2030-01-01T00:00:00Z')
    ON CONFLICT (base_url) DO UPDATE SET
      payee = EXCLUDED.payee, manifest_digest = EXCLUDED.manifest_digest,
      last_seen_at = EXCLUDED.last_seen_at$q$,
  'service role can rotate payee on a verified row via ON CONFLICT upsert');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://upsert.test'),
  false, 'ON CONFLICT payee change clears verification');

RESET ROLE;

-- 19-23: assertions restored from #764 and #770.
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://p.test'), false,
  'verified stays false after re-registration');
SELECT is((SELECT verified FROM providers WHERE base_url = 'https://y.test'), false,
  'new rows default to unverified');
SELECT is((SELECT first_registered_at FROM providers WHERE base_url = 'https://p.test'),
  '2020-01-01T00:00:00Z'::timestamptz, 'first_registered_at does not change on re-registration');
SELECT is((SELECT last_seen_at FROM providers WHERE base_url = 'https://p.test'),
  '2030-01-01T00:00:00Z'::timestamptz, 'last_seen_at is updated on re-registration');
SELECT is((SELECT registered_at FROM providers WHERE base_url = 'https://p.test'),
  '2020-01-01T00:00:00Z'::timestamptz, 'registered_at aliases first_registered_at');

-- 24-25: admin can change trust-anchor fields without losing verification.
SELECT lives_ok(
  $q$UPDATE providers SET payee = 'GADMINUPDATED', base_url = 'https://admin-moved.test',
      network = 'admin-network', manifest = jsonb_build_object('admin', true),
      manifest_digest = 'admin-digest'
    WHERE base_url = 'https://metadata.test'$q$,
  'admin can change verified trust-anchor fields');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://admin-moved.test'),
  true, 'admin trust-anchor updates preserve verification');

SELECT * FROM finish();
ROLLBACK;

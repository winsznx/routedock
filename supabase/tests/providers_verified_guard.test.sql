-- pgTAP coverage for the verified-provider trust anchor (migrations 009 + 010).
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(15);
GRANT ALL ON providers TO service_role;

INSERT INTO providers (name, base_url, modes, payee, manifest, manifest_digest, verified)
VALUES
  ('metadata', 'https://metadata.test', ARRAY['x402'], 'GMETADATA', '{}'::jsonb, 'same', true),
  ('payee', 'https://payee.test', ARRAY['x402'], 'GPAYEEOLD', '{}'::jsonb, 'payee-old', true),
  ('origin', 'https://origin.test', ARRAY['x402'], 'GORIGIN', '{}'::jsonb, 'origin-old', true),
  ('network', 'https://network.test', ARRAY['x402'], 'GNETWORK', '{}'::jsonb, 'network-old', true),
  ('manifest', 'https://manifest.test', ARRAY['x402'], 'GMANIFEST', '{}'::jsonb, 'manifest-old', true);

SET LOCAL ROLE service_role;

SELECT lives_ok(
  $q$UPDATE providers SET name = 'metadata refreshed', description = 'updated description',
      tags = ARRAY['updated'], last_seen_at = NOW()
    WHERE base_url = 'https://metadata.test'$q$,
  'service role can refresh descriptive metadata on a verified provider');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://metadata.test'),
  true, 'descriptive metadata refresh keeps verification');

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

SELECT throws_ok(
  $q$UPDATE providers SET verified = false WHERE base_url = 'https://metadata.test'$q$,
  '42501', NULL, 'service role cannot set verified via update');
SELECT throws_ok(
  $q$INSERT INTO providers (name, base_url, modes, payee, manifest, verified)
    VALUES ('forged', 'https://forged.test', ARRAY['x402'], 'GFORGED', '{}'::jsonb, true)$q$,
  '42501', NULL, 'service role cannot insert a verified provider');

RESET ROLE;

SELECT lives_ok(
  $q$UPDATE providers SET payee = 'GADMINUPDATED', base_url = 'https://admin-moved.test',
      network = 'admin-network', manifest = jsonb_build_object('admin', true),
      manifest_digest = 'admin-digest'
    WHERE base_url = 'https://metadata.test'$q$,
  'admin can change verified trust-anchor fields');
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://admin-moved.test'),
  true, 'admin trust-anchor updates preserve verification');

INSERT INTO providers (name, base_url, modes, payee, manifest)
VALUES ('new', 'https://new.test', ARRAY['x402'], 'GNEW', '{}'::jsonb);
SELECT is(
  (SELECT verified FROM providers WHERE base_url = 'https://new.test'),
  false, 'new provider rows default to unverified');

SELECT * FROM finish();
ROLLBACK;

#!/usr/bin/env bash
# Disposable ci-docker Postgres only. Never accepts a connection string or host.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
container="${1:?pass the disposable test container id}"
read -r -a owner <<< "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' "$container")"
if [[ "${owner[0]:-}" != "${COMPOSE_PROJECT_NAME:?}" || "${owner[1]:-}" != postgres ]]; then
  echo "Refusing database checks outside the current compose test stack" >&2
  exit 1
fi
db=havenworld_migration_upgrade_test
docker exec "$container" createdb -w -U postgres "$db"
sql() { docker exec -i "$container" psql -Xqw -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"; }
repair=apps/server/prisma/migrations/20261219194000_restore_messages_and_marketplace/migration.sql
for migration in apps/server/prisma/migrations/*/migration.sql; do
  [[ "$migration" != "$repair" ]] || break
  sql <"$migration"
done
sql <<'SQL'
INSERT INTO public.users (id, username, email, "passwordHash") VALUES
  ('upgrade-sender', 'upgrade_sender', 'sender@example.invalid', 'fixture-only'),
  ('upgrade-receiver', 'upgrade_receiver', 'receiver@example.invalid', 'fixture-only');
INSERT INTO public.rooms (id,name,"updatedAt") VALUES ('upgrade-room','Fixture room', TIMESTAMP '2026-01-01');
INSERT INTO public.items (id, name, category, "spriteKey")
  VALUES ('upgrade-item', 'Fixture', 'HAIR', 'fixture');
SQL
sql <"$repair"
sql <<'SQL'
DO $test$
BEGIN
  IF (SELECT count(*) FROM public.users WHERE id IN ('upgrade-sender', 'upgrade-receiver')) <> 2
    OR NOT EXISTS (SELECT FROM public.items WHERE id='upgrade-item' AND name='Fixture')
    OR NOT EXISTS (SELECT FROM public.rooms WHERE id='upgrade-room'
      AND "floorTexture"='floor-wood-oak' AND "wallTexture"='wall-plaster-white') THEN
    RAISE EXCEPTION 'Populated migration-only rows were not preserved';
  END IF;
  IF (SELECT count(*) FROM pg_class WHERE oid IN ('public.direct_messages'::regclass,
      'public.marketplace_listings'::regclass) AND relrowsecurity) <> 2 THEN
    RAISE EXCEPTION 'Freshly created tables must use the existing schema RLS posture';
  END IF;
END
$test$;
INSERT INTO public.direct_messages (id, "senderId", "receiverId", content)
  VALUES ('upgrade-dm', 'upgrade-sender', 'upgrade-receiver', 'synthetic body');
INSERT INTO public.marketplace_listings (id, "sellerId", "itemId", "priceCoins")
  VALUES ('upgrade-listing', 'upgrade-sender', 'upgrade-item', 17);
SQL
echo 'Populated legacy upgrade: old rows preserved, new message/listing writes passed'
# An already-present schema can have a different RLS flag because schema push
# does not manage it. This is only an isolated test fixture, not a policy change.
sql <<'SQL'
ALTER TABLE public.direct_messages DISABLE ROW LEVEL SECURITY;
UPDATE public.rooms SET "floorTexture"='fixture-custom-floor', "wallTexture"=NULL WHERE id='upgrade-room';
SQL
sql <"$repair"
sql <<'SQL'
DO $test$
BEGIN
  IF NOT EXISTS (SELECT FROM public.direct_messages WHERE id='upgrade-dm'
        AND content='synthetic body' AND "receiverId"='upgrade-receiver' AND NOT read)
    OR NOT EXISTS (SELECT FROM public.marketplace_listings WHERE id='upgrade-listing'
        AND "priceCoins"=17 AND "itemId"='upgrade-item' AND status='ACTIVE')
    OR NOT EXISTS (SELECT FROM public.rooms WHERE id='upgrade-room'
       AND "floorTexture"='fixture-custom-floor' AND "wallTexture" IS NULL) THEN
    RAISE EXCEPTION 'Existing message or listing was rewritten';
  END IF;
  IF (SELECT relrowsecurity FROM pg_class WHERE oid='public.direct_messages'::regclass)
    OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.marketplace_listings'::regclass) THEN
    RAISE EXCEPTION 'Existing table RLS flags were rewritten';
  END IF;
END
$test$;
SQL
echo 'Already-present objects: message/listing rows and existing RLS flags preserved'
# Incompatible same-name objects must fail rather than silently succeed.
sql -c 'DROP INDEX public."marketplace_listings_sellerId_idx"'
if output=$(sql <"$repair" 2>&1); then
  echo 'Migration incorrectly accepted existing table without a required index' >&2
  exit 1
fi
if ! grep -F 'indexes differ from Prisma' <<<"$output"; then
  printf '%s\n' "$output" >&2
  exit 1
fi
echo 'Incompatible existing schema: rejected as expected'

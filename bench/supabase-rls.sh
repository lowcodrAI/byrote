#!/usr/bin/env bash
# byrote on Supabase's own Postgres image, read through PostgREST as anon and as a signed-in user.
# Usage: bench/supabase-rls.sh   (needs docker; creates byrote-* containers and removes them at the end)
set -euo pipefail
cd "$(dirname "$0")/.."
DB_IMAGE=${DB_IMAGE:-public.ecr.aws/supabase/postgres:17.11.0.006}
REST_IMAGE=${REST_IMAGE:-public.ecr.aws/supabase/postgrest:v14.5}
JWT_SECRET=byrote-check-jwt-secret-of-at-least-32-chars
cleanup() { [ -n "${KEEP:-}" ] && return; docker rm -f byrote-rls-db byrote-rls-rest >/dev/null 2>&1 || true; docker network rm byrote-rls >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker network create byrote-rls >/dev/null
docker run -d --name byrote-rls-db --network byrote-rls -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5497:5432 "$DB_IMAGE" >/dev/null
# The image starts Postgres once to run its init scripts, then restarts it: wait for the second start.
until docker logs byrote-rls-db 2>&1 | grep -q "init process complete"; do sleep 1; done
until docker exec byrote-rls-db pg_isready -U postgres -h localhost >/dev/null 2>&1; do sleep 1; done
# Supabase's compose file gives the authenticator role its password; the bare image does not.
docker exec byrote-rls-db psql -U supabase_admin -d postgres -qc "alter role authenticator with password 'postgres'"

echo "byrote's platform suites, as the postgres role:"
BYROTE_TEST_PG_SCHEMA=public BYROTE_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5497/postgres npx vitest run --no-file-parallelism test/platform.test.ts test/platform-crash.test.ts test/conformance.test.ts 2>&1 | grep -E "×|Tests " || true

docker run -d --name byrote-rls-rest --network byrote-rls -p 127.0.0.1:3901:3000 \
  -e PGRST_DB_URI=postgres://authenticator:postgres@byrote-rls-db:5432/postgres -e PGRST_DB_SCHEMAS=public \
  -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=$JWT_SECRET "$REST_IMAGE" >/dev/null
until curl -sf http://127.0.0.1:3901/ >/dev/null 2>&1; do sleep 1; done
USER_JWT=$(node -e 'const c=require("node:crypto");const b=o=>Buffer.from(JSON.stringify(o)).toString("base64url");const h=b({alg:"HS256",typ:"JWT"}),p=b({role:"authenticated",sub:"someone",exp:Math.floor(Date.now()/1000)+600});console.log(h+"."+p+"."+c.createHmac("sha256",process.argv[1]).update(h+"."+p).digest("base64url"))' "$JWT_SECRET")

failed=0
for table in $(docker exec byrote-rls-db psql -U postgres -d postgres -Atc "select tablename from pg_tables where schemaname='public' and tablename like 'br\_%' order by 1"); do
  rows=$(docker exec byrote-rls-db psql -U postgres -d postgres -Atc "select count(*) from public.$table")
  anon=$(curl -s "http://127.0.0.1:3901/$table?select=*")
  user=$(curl -s -H "Authorization: Bearer $USER_JWT" "http://127.0.0.1:3901/$table?select=*")
  echo "$table: $rows rows in the database; anon sees $anon; a signed-in user sees $user"
  [ "$anon" = "[]" ] && [ "$user" = "[]" ] || failed=1
done
insert=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "content-type: application/json" -d '{"tenant_id":"x","config":"{}","created_at":1,"updated_at":1}' http://127.0.0.1:3901/br_tenants)
echo "anon insert into br_tenants: HTTP $insert"
[ "$insert" = "401" ] || failed=1
[ $failed = 0 ] && echo "passed: no br_* row is readable or writable through the Data API" || { echo "FAILED"; exit 1; }

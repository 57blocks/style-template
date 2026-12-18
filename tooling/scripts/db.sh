#!/usr/bin/env bash
# Local Postgres for the BE-008/BE-009 tests: `tooling/scripts/db.sh up` starts it and
# applies contracts/db/migrations; `tooling/scripts/db.sh down` removes it. Test-only credentials.
# It works in $STYLE_PROJECT (a project made from the template), else the template.
set -euo pipefail
cd "${STYLE_PROJECT:-$(dirname "$0")/../..}"
NAME=styletemplate-pg NET=styletemplate-net IMAGE=postgres:17-alpine PORT=55432

case "${1:-}" in
  up)
    docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
    if ! docker container inspect "$NAME" >/dev/null 2>&1; then
      docker run -d --rm --name "$NAME" --network "$NET" -p "$PORT:5432" \
        -e POSTGRES_PASSWORD=postgres "$IMAGE" >/dev/null
    fi
    # Over TCP: on first start the image runs a temporary, socket-only server
    # for initdb, and a socket check passes before the real server is up.
    for _ in $(seq 60); do
      docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break
      sleep 1
    done
    # By version number: a plain glob sorts V10 before V2.
    for f in $(ls contracts/db/migrations/*.sql | sort -V); do
      docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$NAME" psql -q -v ON_ERROR_STOP=1 -U postgres <"$f" >/dev/null
    done
    echo "STYLE_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:$PORT/postgres"
    ;;
  down)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: tooling/scripts/db.sh up|down" >&2
    exit 2
    ;;
esac

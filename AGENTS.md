# AGENTS.md — code rules

- Layout: `rules/` and `contracts/` (API, migrations, jobs) are the source of
  truth; `tooling/` checks them; `stacks/<lang>/` is the code. Change the
  contract first, then the stacks.
- Run gates through the gate wrapper: `make gate-check` (and `make gate-test-db`
  when you touch data access). Do what its `next` line says. On `INFRA`, fix the
  environment and don't edit code for it. On `STOP`, stop working on that gate
  and show `.gates/escalation.md` to the person; never reset a gate yourself.
- Files in `rules/protected.json` (rules, lint configs, fixtures, test helpers,
  scripts) define what passing means. Edits to them are refused; if a rule
  looks wrong, say so instead of working around it.
- Before you finish, `make gate-check` must pass. Fix every error. Each message names
  its rule (`STY-xxx` style, `BE-xxx` backend) and how to fix it. `make rule
  ID=BE-016` prints one rule and why; read that, not all of `rules/RULES.md`.
- `make test-db` ends with BE-026: every test in `rules/tests.lock` must still
  run, not skipped. Record tests and migrations you add with `make lock` and
  commit the locks with them. Never delete or skip a test to get past it. To
  rename, move or merge a recorded test, don't add a copy beside it: `node
  tooling/scripts/check-tests.mjs --update --replace=<old id> --by=<new id>`.
  A test that goes with nothing in its place is the person's call
  (`--accept-removals`).
- Before opening or updating a pull request, once the gates pass: `make review`
  prints a brief for the review rules (REV-xxx, `rules/REVIEW.md`). Hand it to a
  reviewer with a fresh context (the `style-review` skill does this), fix what it
  finds, and bring anything that changes behaviour to the person.
- Run `make fmt` instead of formatting by hand. Never edit formatter settings.
- Layers: handler/controller → service → repository. Only repositories touch
  SQL; handlers return DTOs and fixed error messages; outbound HTTP goes through
  the platform client. Copy the golden service for your stack, not code you remember:
  - Gin: `stacks/go/internal/{http,service,repository,platform/httpx}`
  - FastAPI: `stacks/python/app/{api,services,repositories,platform}`
  - NestJS: `stacks/ts/src/orders/orders.{controller,service,repository}.ts`, `stacks/ts/src/platform/`
  - Spring Boot: `stacks/jvm/src/main/java/com/example/order/{web,service,repository}`, `com/example/platform`
- Every operation in `contracts/api/openapi.yaml` needs contract tests in every stack:
  a list operation (`x-list: true`) calls `assertQueryBudget` with its
  operationId (BE-008, N+1), a write operation calls `assertIdempotent` (BE-009)
  and, through the framework's test client, `assertIdempotentEndpoint` (BE-010,
  including 10 concurrent retries: BE-011). Implement idempotent writes with
  `INSERT … ON CONFLICT DO NOTHING`, never check-then-insert, and store a
  fingerprint of the request with the key: the same key with another body is
  422 (BE-012). Keys are unique per caller (BE-013) and stay on the row they
  created.
  Helpers: `stacks/go/internal/repository/ordertest`, `stacks/python/tests/contract.py`,
  `stacks/ts/test/contract.ts`, `stacks/jvm/src/test/java/.../OrderContract.java`.
  Run them with `make test-db` (starts a local Postgres in Docker).
- List operations take `limit` (default 20, max 100) and an `after` cursor,
  return `{items, nextAfter}`, check the bounds in the service too, and page by
  keyset (BE-016). Test them with `assertPageBounds`.
- Every route is in `contracts/api/openapi.yaml` with its security, and sits behind the
  stack's auth layer (gin `RequireCaller` group, FastAPI router dependency, Nest
  global guard, Spring `CallerInterceptor`); a public route needs `security: []`
  and an `x-public-reason` (BE-017). Owner-scoped operations filter by the caller
  in SQL and answer another caller's id exactly like a missing one (BE-018).
  Every operation lists its roles in `x-roles` ([] = any signed-in caller);
  enforce them declaratively on the route (gin `RequireRole`, FastAPI
  `require_role`, Nest `@Roles`, Spring `@RequiresRole`), never by hand in a
  handler. Missing role → 403, missing caller → 401 (BE-019).
  An `x-row-scope` operation filters rows in SQL by the caller's scope: any of
  their values and everything below them in the hierarchy table (recursive
  CTE, parent → child, never upwards). A caller without the attribute sees
  nothing, never everything (BE-020). SQL fragments shared between queries are
  named constants (UPPER_CASE; in Go, whose names are never all caps, a const
  ending in `SQL`); anything else concatenated into SQL is BE-002.
- Region management (`/admin/regions`): a region admin writes only strictly
  below the regions they cover, never those regions themselves (BE-022); moves
  that create cycles and deletes of regions in use are 409 (BE-021). PUT and
  DELETE are `x-idempotency: natural`: upsert, and a repeated DELETE is 404
  (BE-023). A POST is natural only when a required request field identifies
  what it creates (`x-natural-key`, like `POST /payments` on `paymentRef`):
  insert with `ON CONFLICT (<key>) DO NOTHING`, return the stored row on a
  repeat (200), 409 when the key comes with another body. Otherwise a POST
  needs an Idempotency-Key. Every tree
  write checks and writes inside the repository's tree lock (`InTreeLock` /
  `lock_tree` / `inTreeLock`), so racing writes can't make a cycle or an orphan;
  a delete refused by `orders_region_fkey` is 409 (BE-024). `GET
  /admin/regions` lists the caller's subtree (covered regions included), paged
  by code; no region header means an empty list (BE-016, BE-020).
  `?parent=<code>` narrows it to that region's direct sub-regions, inside the
  caller's subtree: a filter on a row-scoped list must apply within the scope
  query, never as a separate query on the table (BE-020). `?depth=N` (0..10,
  not with `parent`) counts levels from the caller's covered regions, never
  from the top of the tree. Mark each filter parameter with its `x-filter`
  kind; the lint asks for `assertDepthFilter` or `assertScopedFilter` to match.
  `?sort=code|-code|parent|-parent` orders the list. Its `after` cursor is
  opaque, holds the sort and the last row's sort key, and is refused by any
  other sort. Pick the order from fixed SQL branches; never concatenate it
  (BE-002, BE-016). `?q=` searches codes as a literal substring, case
  ignored: use strpos, not LIKE with the raw keyword, so `%` and `_` are plain
  characters (BE-025). Top-level
  regions come only from `PUT /admin/root-regions/{code}` with the
  `region-root-admin` role: create-only, 409 for a code under a parent, never a
  move. `DELETE /admin/root-regions/{code}` deletes only an empty top-level
  region: 409 while it has sub-regions or orders, 404 for a sub-region
  (BE-021, BE-023, BE-024).
- Scheduled jobs are declared in `contracts/deploy/jobs.yaml` with their own
  `lockId` and a run-once entrypoint per stack. A job does its work through
  the stack's single-flight helper (`platform/singleflight`, `single_flight`,
  `single-flight`, `SingleFlight`), which takes the lock on one pinned
  connection, skips when it is taken, and unlocks on that connection even on
  error (BE-015). Test it with `assertSingleFlight`.
- Postgres schema changes: add a new file in `contracts/db/migrations/`. Never edit or
  delete an existing one (BE-007), whatever language it is written in. In a
  Kysely migration set `lock_timeout` first, build indexes on existing tables
  with `CREATE INDEX CONCURRENTLY`, and add foreign keys and NOT NULL in the
  NOT VALID → VALIDATE steps (BE-006).
- SQL that can take no bind parameters (DDL) carries a `// BE-002: <reason>`
  comment saying why the text is safe; never use it to skip a parameter.
  Likewise `// STY-007: <reason>` for an environment read the config module
  can't serve (a decorator argument evaluated before injection). Never
  branch on `NODE_ENV === "test"`: build the app with
  `createApp({ logger, databaseUrl })` (`stacks/ts/src/app.ts`) and keep
  `main.ts` free of test branches.
- Don't silence a finding. If a suppression is truly needed, name the rule and
  give the reason (`STY-004`); the linters reject anything less.
- `rules/levels.json` turns rules down for this project (warn or off, with a
  reason and maybe an expiry). It is part of `rules/`: never change it to make a
  check pass; say which rule is blocking and why instead.
- Never edit `rules/`, lint configs, `tooling/ast-grep/` or `fixtures/` to make a check
  pass. Those change only in a reviewed rule change, together with `make verify`.

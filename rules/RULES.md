# Code style rules

[中文版](RULES.zh-CN.md)

Every rule has one id, used in lint messages, reviews and this page. The
machine-readable copy is [`rules.json`](rules.json): it maps each id to the
native rule that enforces it in each language. `make verify` proves that every
mapping fires on a deliberate violation in `*/fixtures/violations/` and that the
golden examples stay clean.

A rule that no tool enforces does not belong here. The review checklist,
[REVIEW.md](REVIEW.md) (REV-xxx), holds those: `style review` hands it to a reviewer.

| Id | Rule |
|---|---|
| STY-001 | Formatted by the language's formatter |
| STY-002 | Imports sorted, no wildcard imports |
| STY-003 | Naming follows the language convention |
| STY-004 | A suppression names the rule and a reason |
| STY-005 | Errors are never silently dropped |
| STY-006 | Log with the logger, never print |
| STY-007 | Env vars are read only in the config module |
| STY-008 | Complexity ≤ 10 per function |
| STY-009 | No untyped escape hatches |
| STY-010 | A TODO names a ticket: `TODO(ABC-123)` |
| STY-011 | What the type checker proves wrong or pointless isn't written |
| STY-012 | No conditional expression nested in another |
| STY-013 | No magic numbers: anything but 0, 1 and -1 gets a name |
| STY-014 | A switch handles every case |
| STY-015 | Catch a specific error, never every exception |

Which tool and native rule enforce each of these in each language, and the
fixtures that prove it, are in [ENFORCEMENT.md](ENFORCEMENT.md), generated
from `rules.json`.

Every lint rule a stack's config turns on maps to one of these ids in
`rules.json`; verify fails on an enabled rule with no id (checked for
TypeScript, where the type-aware presets turn on dozens at once).

## Backend rules (Gin, FastAPI, NestJS, Spring Boot, Postgres)

These assume the layering in `AGENTS.md`: handler/controller → service →
repository, with outbound HTTP in a platform module. Without a fixed layout a
rule like BE-001 can't be checked by a tool.

| Id | Rule |
|---|---|
| BE-001 | Handlers never touch the database or repositories |
| BE-002 | SQL is parameterized, never built from strings |
| BE-003 | Outbound HTTP has a timeout |
| BE-004 | Secrets never reach the logs |
| BE-005 | Internal error text never reaches the client |
| BE-006 | Migrations use lock-safe Postgres DDL |
| BE-007 | An applied migration is never edited |
| BE-026 | A recorded test is never removed or skipped silently |

Per language: [ENFORCEMENT.md](ENFORCEMENT.md). In short: BE-001 is an import
rule (depguard, import-linter, `no-restricted-imports`, Checkstyle
`ImportControl`); BE-002 to BE-005 are linter and ast-grep rules; BE-006 is
squawk on SQL migrations and ast-grep on Kysely migrations; BE-007 is the
checksum lock over SQL, TypeScript and Prisma migrations. BE-026 is a lock
too: `tests.lock` lists every test that ran, and after `make test-db` each
stack's test report (JUnit XML, or `go test -json`) is compared with it.

BE-004 and BE-005 are heuristics: they match names (`password`, `token`, …)
and shapes (`err.Error()` inside `c.JSON`). They catch the common mistake, not
every one. A real exception is suppressed with a `STY-004` reason, which a
reviewer then sees.

### Why

- **BE-001.** A handler that queries the database skips the business rules and
  makes the transport layer impossible to test without a database.
- **BE-002.** String-built SQL is the classic injection hole, and the one an
  agent most often writes when "just filtering by a field".
- **BE-003.** A call without a timeout lets one slow dependency exhaust every
  worker. Default clients in Go, Java and `fetch` have none.
- **BE-004.** Logs are kept longer and read by more people than the database.
- **BE-005.** Exception text leaks table names, SQL, hostnames and stack details.
  Log it in full; answer with a fixed message.
- **BE-006.** On a live table, `ADD COLUMN ... NOT NULL` without a default,
  a non-concurrent `CREATE INDEX`, or `DROP COLUMN` take long locks or break
  running code. squawk also requires `lock_timeout` and `statement_timeout`.
- **BE-007.** An edited migration has already run everywhere in its old form;
  the edit only runs on fresh databases, so environments drift apart.
  Flyway checks the same thing at runtime; this catches it in review.
- **BE-026.** A deleted or skipped test leaves the suite green, so "never loosen
  a test to make a check pass" can't rest on the instruction alone. The lock
  records every test that ran, per stack; after a test run, a locked test that
  is missing from the report, or skipped, fails `make test-db`. New tests are
  always fine, and a failed test still counts as present: the run has already
  failed for it. A missing report means the tests didn't run, which the gate
  treats as infra. A locked test whose suite (file, package or class) didn't
  run is not checked locally, so a run of the tests a change touches is
  enough. The change records its new tests with `style lock` (`make lock`),
  which only adds, so an agent may run it, and commits the lock. A test
  removed on purpose leaves the lock through `style lock --accept-removals`: a
  person's call, which the protect hook refuses to agents. CI's full run
  checks with `style lock --ci`: every locked test ran, and every test that
  ran is locked. A test that was renamed, moved or merged into a new
  one is recorded with `style lock --replace=<old id> --by=<new id>`: the old
  id leaves the lock when it no longer runs and the new test ran and wasn't
  recorded before. A recorded test only goes when a new one takes its place,
  so an agent may run it, and the lock's diff shows review which test stands
  in for which; an existing test can't stand in for a deleted one. In a project init set
  up around its own test commands, `.style/ADOPTION.md` (step 7) gives the flag
  each stack's test run needs to write its report.

### Rules proven by tests (BE-008 to BE-025)

N+1 queries and idempotency can't be seen in source code; they show up only
when the code runs against a database. They are enforced in three layers:

1. **The spec names what must be tested.** `contracts/api/openapi.yaml` marks list
   operations with `x-list: true`; every post/put/patch/delete is a write.
   `tooling/scripts/check-api-tests.mjs` (part of `make check`) fails if any list
   operation lacks an `assertQueryBudget(…"operationId"…)` call, or any write
   lacks an `assertIdempotent(…"operationId"…)` call, or any write lacks an
   `assertIdempotentEndpoint(…"operationId"…)` call, in any stack's tests.
2. **The helpers measure, the test only wires them.**
   - `assertQueryBudget` counts the SQL statements sent while listing after
     seeding 1 row and then 10 rows. More statements for 10 rows than for 1 is
     N+1; more than the budget fails too. It also checks the list returned the
     seeded rows, so a test that lists nothing can't pass.
   - `assertIdempotent` (BE-009) sends the same write twice with one idempotency key and
     requires one stored row and one result, then a different key to give a
     different result, so a test that writes nothing can't pass.
   - `assertIdempotentEndpoint` (BE-010) does the same through the framework,
     with real HTTP requests: no `Idempotency-Key` header must give a 4xx, the
     same header twice one stored row and one id. BE-009 alone can't see a
     handler that ignores the header and makes up a key: the repository is
     idempotent, the endpoint is not.
   - The same helper then sends the request 10 times at once with one key, as
     a client retrying on timeout would (BE-011): every response must be 2xx
     with the same id, and one row stored. A check-then-insert implementation
     (SELECT by key, INSERT when missing) passes every sequential check and
     fails here: the racing requests all miss the lookup and the losers hit
     the unique index. `INSERT … ON CONFLICT DO NOTHING` passes.
   - Before that, it reuses a key with a different body (BE-012). That is a
     client bug, not a retry: the endpoint must answer 422, leave the stored
     order alone, and still return the original result for the original body.
     The golden services store a fingerprint (sha256 of the canonical request,
     not of the raw bytes, so JSON formatting doesn't matter) next to the key
     (`orders.idempotency_fingerprint`, migration V5) and compare it on a repeat.
   - Then Bob sends Alice's key with another body (BE-013). Clients pick keys,
     so two callers will collide: Bob must get his own new order, not Alice's,
     and not a 422 that would tell him her key exists. Keys are unique per
     `(idempotency_scope, idempotency_key)` (migration V6), the scope being the
     caller (`X-User-Id` stands in for real authentication).

#### Paging (BE-016)

Every list operation is paged by a bounded `limit` and an `after` cursor.

- **In the spec** (`make check-api`): `limit` has `minimum >= 1`, a `default`,
  and a `maximum` no larger than 100 (`MAX_PAGE_SIZE` in the lint); `after`
  exists. A list operation without them is a finding.
- **At run time** (`assertPageBounds`, through the framework): with 150 rows,
  no `limit` returns the default 20; `limit=100` returns 100; `limit=101`, `0`,
  `-1`, `abc` and `after=-1` are 4xx; following `nextAfter` with `limit=100`
  visits every row exactly once and stops. Broken fixtures: an endpoint that
  takes any limit, and one that returns everything when no limit is sent (what
  most clients do).
- The bounds are checked in the service too, not only the handler, so no
  caller can ask the repository for the whole table. Paging is by keyset
  (`WHERE id > after ORDER BY id`), which costs the same on page 1000 as on page 1.
- Out-of-range answers are any 4xx: FastAPI's own validation says 422, the
  others say 400.

#### Authorization (BE-017, BE-018)

**BE-017: every route is in the spec, and every non-public route refuses
anonymous callers.** Auth is applied once, to everything, with explicit
opt-outs: gin's `RequireCaller()` group, FastAPI's router-level
`Depends(require_caller)`, Nest's global `APP_GUARD` with `@Public()`, Spring's
`CallerInterceptor` from `WebConfig` with `@PublicEndpoint`. A new endpoint is
protected without anyone remembering to protect it.

- **In the spec** (`make check-api`): every operation has a security
  requirement (the global `security`, or its own); a public one says
  `security: []` and gives an `x-public-reason`. Every stack must have an
  `assertRouteCoverage` test.
- **At run time** (`assertRouteCoverage`): the test lists the routes the
  framework *really* registered (gin's `Routes()`, FastAPI's router tree,
  Nest controller metadata, Spring `@RequestMapping`s), then: every route must
  be an operation in the spec (an undocumented route is an unaudited one),
  every operation must be served, and every protected one must answer an
  anonymous request with 401. It reads the same `contracts/api/openapi.yaml` the lint
  reads. Broken fixtures: handlers registered without the auth layer, plus an
  undocumented `/admin/stats`.

**BE-018: owner-scoped operations never expose another caller's data.**
Operations marked `x-owner-scoped` filter by the caller in the query itself
(`WHERE owner_id = $caller`, migration V7). `assertOwnerScoped`: Alice creates
an order and sees it; Bob must not see it, and his answer for her id must be
the same as for an id that doesn't exist (404 both), or the difference tells
him which ids are real. Broken fixture: a lookup by id alone.

**BE-019: every operation declares the roles it needs; a caller without them
gets 403.** Each operation has `x-roles` in the spec: `[]` for any signed-in
caller, `[admin]` for `GET /admin/orders/{id}` (any caller's order, for
support; not owner-scoped, so it needs a role). Roles are declared next to the
route, never checked by hand inside a handler: gin `RequireRole(...)` on the
`/admin` group, FastAPI `Depends(require_role(...))` on the admin router, Nest
`@Roles(...)` read by the global guard, Spring `@RequiresRole(...)` read by
`CallerInterceptor`.

- **In the spec** (`make check-api`): every operation has an `x-roles` list; a
  public operation can't require roles; every stack has an
  `assertRoleCoverage` test.
- **At run time** (`assertRoleCoverage`, over the same real route inventory as
  BE-017): for every protected operation, a signed-in caller with no roles
  gets 403 when `x-roles` is non-empty, and does *not* when it is empty (the
  code requires a role the spec doesn't list); a caller holding the roles gets
  neither 401 nor 403. 401 means "who are you?", 403 "you may not". Broken
  fixture: the admin route behind authentication but without its role check.

**BE-020: row-scoped operations show only rows in the caller's scope, and
nothing when the caller has none.** Roles decide whether a caller may use an
operation; row scope decides which rows they see once inside.
`GET /support/orders/{id}` needs the `support` role (BE-019) and declares
`x-row-scope: { attribute: region, hierarchy: regions }`:

- A caller covers **several regions** (`X-User-Region: us,eu-west`, standing in
  for a token claim).
- Regions form a **tree** in the `regions` table (migration V9: eu → eu-west,
  eu-central; us → us-east). Covering a region covers its whole subtree: an
  `eu` manager sees eu-west and eu-central orders. Never upwards: an `eu-west`
  agent doesn't see orders filed at `eu` level.
- The scope is computed in SQL with a recursive CTE over `regions`, starting
  from the caller's codes and walking `parent → child`; unknown codes and an
  empty list give an empty scope, and the service denies an empty list before
  querying. Orders carry `region` (migration V8, set by fulfilment).

- **In the spec** (`make check-api`): every `x-row-scope` operation has an
  `assertRowScoped(…"operationId"…)` test in every stack.
- **At run time** (`assertRowScoped`): an eu-west order must be visible to
  callers covering `[eu-west]`, `[eu]` and `[us, eu-west]`; hidden from
  `[eu-central]`, `[us]`, `[eu-west-9]` (unknown) and `[]`; and an eu-level
  order hidden from `[eu-west]`. Hidden answers equal the answer for a missing
  row.

Five broken fixtures per stack, each caught by exactly the check aimed at it:

| Broken lookup | Caught by |
|---|---|
| never filters | every "hidden" case |
| filters only when the caller has regions | `[]` sees the row |
| reads only the first region | `[us, eu-west]` doesn't see it |
| exact match, ignores the tree | `[eu]` doesn't see an eu-west row |
| walks the tree upwards | `[eu]` doesn't see it, and `[eu-west]` sees an eu row |

#### Managing the region tree (BE-021, BE-022, BE-023)

`PUT /admin/regions/{code}` (create, or move under a new parent) and
`DELETE /admin/regions/{code}` need the `region-admin` role (BE-019). An admin
covering regions R works **strictly below** R.

**BE-021: writes keep the tree a tree.** Moving a region under its own
descendant (or itself) is 409; deleting a region that still has sub-regions or
orders is 409; a refused write changes nothing. (`x-tree: regions` in the spec;
`assertTreeIntegrity`.)

**BE-022: scoped writes stay inside the caller's subtree.** The target and the
new parent must lie in the subtree of R, and the regions in R themselves are
read-only: an `eu-west` admin may create `eu-west-b`, but not move or delete
`eu-west`, which would let them escape their own scope. Everything outside is
404, the same as a missing region, and changes nothing; a caller covering no
region can write nothing. (`x-write-scope`; `assertScopedWrites`.)

**BE-023: naturally idempotent writes.** A PUT that sets a resource to a state,
and a DELETE, are safe to repeat without an Idempotency-Key: the same PUT twice
is 201 then 200 with one region; a repeated DELETE is 404, not an error. Marked
`x-idempotency: natural` (PUT or DELETE only; the lint refuses it on a POST,
which creates something new each time), these operations are exempt from the
key-based rules (BE-009..014) and need `assertNaturallyIdempotent` instead.

Broken fixtures per stack, each through one harness that turns off one check:
no integrity checks (BE-021), no scope check (BE-022), the covered regions
writable (BE-022), a plain INSERT instead of an upsert (BE-023). The harness
with every check on runs too and must pass, so a failing variant fails
because of the check it lacks, not because the harness is wrong.

#### Filtering a scoped list (BE-020)

`GET /admin/regions?parent=<code>` lists only that region's direct
sub-regions. A filter on a row-scoped list is where scope leaks most easily:
the plain list is scoped, and then a filter added later queries
`WHERE parent = :p` against the whole table. So the lint requires, for
every query parameter of an `x-row-scope` operation other than `limit` and
`after`, an `assertScopedFilter(…"operationId", "param"…)` test in every
stack.

The helper checks that `parent=eu-west` returns exactly the direct children
(no grandchildren); that a caller covering `eu-west` gets only `eu-west` for
`parent=eu` (not its sibling `eu-central`) and nothing for `parent=us`, with
the same answer as for a region that doesn't exist; that a caller with no
scope gets nothing; that an invalid value is a 4xx; and that paging one row at
a time keeps the filter. In every stack the filter goes into the same query as
the subtree (`... FROM scope WHERE parent = :p`), so it can only narrow the
scope. The broken fixture keeps the plain list scoped and answers the filter
from the whole table; BE-020 catches it.

#### Depth filter (BE-020)

`GET /admin/regions?depth=N` lists only regions at most N levels below a
covered region (`depth=0` is the covered regions themselves; at most 10; not
together with `parent`). Depth is counted from the caller's regions, never
from the top of the tree: a bug that computes it as a property of the tree
alone lets a caller covering `eu-west` see `eu`, `us` and their children.

Each filter says what kind it is (`x-filter: children` or `x-filter:
depth` on the parameter), and the lint asks for the matching test:
`assertDepthFilter` for a depth filter, `assertScopedFilter` for the others.
`assertDepthFilter` checks each level on a tree with a child and a grandchild
under `eu-west`. It also checks that a caller covering `eu-west` never sees
its parent or siblings, however deep; that a region under two covered regions
(`eu` and `eu-west`) is listed once; that a caller without scope sees nothing;
that invalid depths and `depth` with `parent` are 4xx; and that paging keeps
the filter. The scope cases come first, because pytest, `node:test` and JUnit
stop at the first failure and a leak must be reported as BE-020. The query
walks the subtree with `UNION ALL` and a depth column, then lists each
region once (`DISTINCT`).

#### Sorting a paged list (BE-016)

`GET /admin/regions?sort=` takes `code` (the default), `-code`, `parent` or
`-parent` (parent, then code to break ties; a leading `-` reverses the whole
order). Keyset paging must follow the order: with `-code` the next page is
`code < last`, with `parent` it is `(parent, code) > (last parent, last
code)`. A cursor that holds only the last code pages correctly for one order
and repeats or skips rows for every other. So `after` is an opaque cursor
(base64url of sort, last parent and last code), with no pattern in the spec.
The service refuses a cursor issued for another order (400).

A sort parameter is marked `x-sort: true`, and the lint requires an
`assertSortedPaging(…"operationId", "param"…)` test for it. The helper builds
a tree with tied parents and checks each order in full and two rows at a time
(same rows, same order, each once). It also checks that no sort means code;
that an unknown sort, a malformed cursor and a cursor from another order are
4xx; and, first, that sorting doesn't widen a caller's scope (BE-020). Sort
parameters are not filters, so the filter rule skips them.

The query stays one fixed statement for every request: the sort picks among
four `ORDER BY CASE …` branches and their keyset conditions instead of being
concatenated into SQL, which would be BE-002. Rows are deduplicated in a
subquery, because `SELECT DISTINCT` can't order by expressions outside its
select list. The broken fixture orders as asked but always pages with
`code > after`; BE-016 catches it in every order except `code`.

#### Keyword search (BE-025)

`GET /admin/regions?q=` keeps the regions whose code contains the keyword,
ignoring case (1 to 30 characters, combinable with the other filters and
every sort). The usual way to write this, `code LIKE '%' || :q || '%'`, is
parameterized and passes BE-002, but `%` and `_` in the keyword are still
wildcards: `q=_` matches every region. That is a new runtime rule, BE-025:
search input is matched literally. Every stack uses `strpos(code, lower(:q))
> 0`, a plain substring test with no pattern language to escape. (Where LIKE
is needed, for example to use an index, escape `\`, `%` and `_` and add
`ESCAPE '\'`.)

A parameter marked `x-filter: search` needs an
`assertSearchFilter(…"operationId", "param"…)` test on any operation, row
scoped or not. The helper first checks the scope (a caller covering `eu-west`
searching `eu` sees only its subtree; no scope, nothing; BE-020). Then it
checks that `_`, `%`, `e_` and a backslash match nothing (BE-025). Then it
checks substrings, case, the 30-character limit, and that paging keeps the
search. The broken fixture searches with an unescaped LIKE, scoped and paged
correctly; BE-025 catches it.

#### A POST deduplicated on a natural key (BE-023)

Some POSTs carry their own identity: a payment processor reports a payment
with its own reference, and retries until it gets an answer, also in
parallel. Such an operation needs no Idempotency-Key. The spec marks it
`x-idempotency: natural` with `x-natural-key: <field>`, and the field must
be required in the JSON body, or the key deduplicates nothing. The lint
then asks for `assertNaturalKeyDedup` instead of the key-based tests
(BE-009..014). A natural POST without `x-natural-key` is still refused.

The helper is generic: `send(key, variant)` posts the request and returns
the status and the resource id, and `stored(key)` counts the rows with that
key. It checks five things:

- the first request is 201;
- the same request again is 200 with the same id, and nothing new is stored;
- the key with another body is 409 or 422;
- ten concurrent first requests with a new key are all 2xx with one id and
  store one row;
- another key is another resource.

The sample is `POST /payments` (recordPayment, role `payment-processor`),
backed by a unique `payment_ref` (V12) and `INSERT … ON CONFLICT
(payment_ref) DO NOTHING RETURNING id`, then a read of the stored row to
compare. The broken fixture is the likely mistake: a plain INSERT that
answers the unique violation with 409. A processor retrying a payment that
was recorded is told it failed, and every concurrent copy but one gets 409.

#### Creating and deleting top-level regions (BE-021, BE-023, BE-024)

`PUT /admin/root-regions/{code}` (putRootRegion) needs the `region-root-admin`
role: a region admin writes only strictly below the regions they cover, so no
region admin can add a root. It is create-only: a new code is 201, a repeat
200 (natural idempotency), and a code that already exists under a parent is
409. It never moves a region to the top, because that would take the region
and its subtree out of every admin's scope; moves stay with putRegion. It runs
inside the same tree lock as every other tree write.

The spec marks it `x-tree: { table: regions, roots: true }`. The cycle and
move helpers don't fit a root, so for a root write the lint requires
`assertRootRegionWrites` instead. That helper checks the repeat, the 409 (and
that nothing moved), and two races: a root creation against a region admin
creating the same code under `eu`, and two root creations of one code. Each
race must create the region exactly once and never answer 5xx. The broken
fixture creates roots with an upsert (`ON CONFLICT DO UPDATE SET parent =
NULL`), which quietly moves `eu-west` to the top; BE-021 catches it.

`DELETE /admin/root-regions/{code}` (deleteRootRegion) uses the same role. It
deletes only an empty top-level region: 204, then 404 on a repeat. A root
with sub-regions or orders is 409, and a sub-region is 404 here, because
sub-regions are deleteRegion's, inside a region admin's scope. It checks and
deletes inside the tree lock, and the foreign keys on `regions.parent` and
`orders.region` turn a child or order that slips in after the check into a
409, never a 500. `assertRootRegionWrites` takes both operations: it also
checks these deletes, and races a root deletion against a region admin
creating a child under it (no orphan, no 5xx).

The broken fixtures pair a sloppy create with a plain `DELETE`. A second
variant creates carefully and deletes plainly, because Python, TS and Java
stop at the first failed assertion: without it, the delete checks would never
be shown to fire in those stacks.

Nobody covers a new root until the identity provider grants some admin that
region (`X-User-Region`).

#### Listing regions (BE-008, BE-016, BE-020)

`GET /admin/regions` (listRegions) is the read side of region management. It
adds no rule of its own: it is a list (`x-list`) and row-scoped
(`x-row-scope`), so the lint already demands a query-budget, a paging and a
row-scope test for it in every stack. A region is "in scope" when it lies in
the caller's subtree, covered regions included (they are read-only, not
hidden). It pages by code (`after` is the last code of the previous page), so
the paging helpers treat keys and cursors as text: an integer id and a
string code page the same way, and a cursor that can't be one (`after=-1`)
is still a 4xx. The broken fixture lists the whole table, paged correctly;
BE-020 catches it.

#### Concurrent writes to the tree (BE-024)

Each check BE-021 and BE-022 make is true only if nobody changes the tree
between the check and the write. Two admins moving a under b and b under a at
the same moment both pass the cycle check, and together they make a cycle. So
every tree write runs in one transaction that first takes a transaction-scoped
advisory lock on the whole tree (`pg_advisory_xact_lock(4815162343)`), then
checks, then writes. Tree writes are rare, so one lock for the whole tree is
simpler than row locks (which would have to lock every ancestor) and costs
nothing that matters; SERIALIZABLE would also work but turns each lost race
into a retry loop.

Orders are written without the tree lock, so a region can gain an order
between the in-use check and its delete. The foreign key `orders_region_fkey`
(V10 adds it `NOT VALID`, V11 validates it, so neither blocks writes on a big
table) refuses that delete, and the services turn it into 409, not 500.

`assertConcurrentTreeWrites` races both cases a few times behind a start
barrier: at most one of two crossing moves succeeds and no cycle remains, a
delete racing a child's creation leaves no orphan, and nothing is 5xx. The
broken fixture is the golden harness with the lock off and a 50 ms pause
between check and write (the latency a real service has); the same pause with
the lock on must pass, so the lock is what makes the difference.

The TS tests start the real `AppModule` (guard included), not a module
assembled in the test, so the wiring under test is the one that ships.

#### Scheduled jobs (BE-015)

A scheduled job is declared in
[`contracts/deploy/jobs.yaml`](../deploy/jobs.yaml): a name, a cron schedule, an
advisory lock id of its own, and a run-once entrypoint per stack (a `cmd/`
binary, `python -m`, a compiled Node script, a Gradle `JavaExec` task). Any
scheduler runs those commands; `tooling/scripts/render-cronjobs.mjs <stack> --image …`
renders Kubernetes CronJobs (`concurrencyPolicy: Forbid`). The template itself
declares no job.

A job does its work through its stack's single-flight helper
(`internal/platform/singleflight`, `app/platform/single_flight.py`,
`src/platform/single-flight.ts`, `com.example.platform.SingleFlight`). The
helper pins one connection and takes the lock on it through a lock repository
(the lock statements are SQL, so they live in a repository like any other),
skips while another instance holds it, and unlocks on that connection even
when the work fails.

- **Statically** (`make check-jobs`, in `make check`): every job has a schedule
  and a lock id no other job takes, and every stack has an entrypoint file.
- **At run time** (`assertSingleFlight`): each stack's helper runs a test-only
  job. With another session holding the lock, a run must skip and change
  nothing; with it free, it must run; and afterwards `pg_locks` must show no
  holder. Broken fixtures: a job without the lock, and one that never unlocks.
- **For real**: `make verify` runs every entrypoint command in `jobs.yaml`
  against the test database, so the scheduler's commands are known to work.

Why a lock when the CronJob already forbids overlap: `Forbid` covers one
CronJob in one cluster. Two clusters, a manual run, or the same job scheduled
in-process on every replica would still overlap.
   Counting happens on the driver: a pgx `QueryTracer` (Go), SQLAlchemy's
   `before_cursor_execute` (Python), a wrapped `pool.query` (TS), a JDBC
   `Connection` proxy (Java).
3. **The helpers are themselves tested.** Each stack has a deliberately broken
   repository in `fixtures/runtime` (per-row item loading; an insert that
   ignores the key). `make verify` runs the same helpers against it and
   requires an assertion failure naming BE-008 and BE-009. A broken endpoint
   (never reads the header) must fail naming BE-010, and a check-then-insert
   endpoint (with a 50 ms pause between its two statements, standing in for
   production latency) must fail naming BE-011, and an endpoint that keys on
   the header alone (ON CONFLICT, no fingerprint) must fail naming BE-012, and
   the golden service called with one scope for everybody must fail naming
   BE-013.

| | Go | Python | TS | Java |
|---|---|---|---|---|
| Repository test | `internal/repository/order_repository_test.go` | `tests/test_order_repository.py` | `test/orders.repository.test.ts` | `OrderRepositoryTest.java` |
| Endpoint test (BE-010) | `internal/http/order_handler_test.go` (httptest) | `tests/test_orders_api.py` (httpx ASGI) | `test/orders.api.test.ts` (Nest testing) | `OrderControllerTest.java` (MockMvc) |
| Broken fixtures | `fixtures/runtime/bad_*_test.go` | `fixtures/runtime/test_bad_*.py` | `fixtures/runtime/bad.*.test.ts` | `fixtures/runtime/java/.../Bad*Test.java` |

Still not covered: pagination limits beyond the spec's `maximum`, and
authorization coverage.

## Fitting existing code

The rules have run against existing NestJS services (pg, Kysely, Prisma;
migrations in SQL and TypeScript). What they accept, so they hold an existing
project to the rules without flagging what it doesn't choose:

- **False positives stay fixed.** A fixture line marked `expect-clean: ID`
  must get no finding of that rule.
- **BE-001 knows the database libraries.** TypeScript controllers may not
  import pg, postgres, mysql2, better-sqlite3, TypeORM, Prisma, Knex, Kysely,
  Drizzle, Sequelize, MikroORM or Mongoose, nor a repository. A type-only
  import (`import type { Row } …`) is allowed: it adds no runtime dependency.
- **BE-002 has a reasoned escape.** Some SQL takes no bind parameters
  (`CREATE SUBSCRIPTION … CONNECTION '…'`, a DDL column list generated from
  constants). A `// BE-002: <reason>` comment right above the statement tells
  the TypeScript rule a person checked it; an empty reason is still a
  finding.
- **STY-003 leaves names you don't choose alone.** Decorator factories are
  PascalCase (`IsHttpUrl`). Type and DTO class properties mirror outside data:
  AWS SDK shapes (`TagKey`), wire formats (`pay_to`, `job_id`), environment
  variables (`NODE_ENV`). A constant used like a type may be PascalCase: a
  client constructor from a factory (`const CredentialsClient =
  makeGenericClientConstructor(…)`), a schema. A constant holding a function
  is camelCase or PascalCase, never UPPER_CASE (`notFound`, not `NOT_FOUND`).
  Your own functions, methods and variables are still checked.
- **Every enabled TypeScript lint rule has an id.** The `strict-type-checked`
  rules map to STY-004 (comment directives), STY-005 (promises and errors),
  STY-009 (`no-unsafe-*`, non-null assertions) and STY-011. verify rejects a
  rule enabled without an id. `no-unsafe-class-instance-assignment` is off:
  passing an object literal where a class type is expected is how Nest takes
  options.
- **Tests live where the project keeps them.** `*.test.ts`, `*-test.ts`,
  `*.spec.ts` and `test/` or `tests/` directories get test rules: `console`,
  complexity, `!` and loosely typed fixtures are allowed there.
- **STY-007 (TS) accepts the usual config file names**: `config/`,
  `config.*`, `*.config.*`, `env.*`, `*-env.*`, `*.env.*`. A
  `// STY-007: <reason>` comment above a statement, field or decorator
  covers the case the config module can't: a decorator argument, evaluated
  at module load before dependency injection exists.
- **Entrypoints are not exempt from STY-007.** An entrypoint that reads
  `process.env.NODE_ENV === "test"` (to silence the logger, or not to listen
  when a test imports `main.ts`) holds a test branch in production code, and
  an exemption would also let it read secrets past the config module's
  checks. The fix is structural: `src/app.ts` exports
  `createApp({ logger, databaseUrl })`; `src/main.ts` loads the config, calls
  it and listens, with no branch; a
  test builds the app itself (`createApp({ logger: false, databaseUrl })`, or
  `Test.createTestingModule` to override providers) and never imports
  `main.ts`. The STY-007 message says so.
- **Lint a project with its own TypeScript.** TypeScript 6 doesn't load
  `@types/node` unless `types` names it, so a TS 5 project linted with TS 6
  reports every `Buffer` and `process` as unresolved, and `no-unsafe-*`
  multiplies that into thousands of findings. The gate classes TS2591 ("Do you
  need to install type definitions for node") as INFRA, so an agent fixes the
  environment instead of the code. Use the project's TypeScript, or name
  `types` in its tsconfig.
- **Migrations are locked whatever they are written in.** The checksum lock
  (BE-007) covers any file named like a migration (`V3__x.sql`, `0012_x.ts`,
  `.js`, `.py`); an `index.ts` that lists them is not locked. A directory
  named like a migration holding `migration.sql` (Prisma) is locked as
  `<dir>/migration.sql`; `migration_lock.toml` is not a migration.
- **Kysely and Prisma migrations are checked for BE-006.** Five ast-grep
  rules check Kysely migrations under `**/migrations/**`: an index on an
  existing table without CONCURRENTLY, no `lock_timeout`,
  `addForeignKeyConstraint`, `setNotNull()` and `setDataType()`. An index on
  a table created in the same migration is fine. Prisma generates
  `CREATE INDEX` without CONCURRENTLY: create the migration with
  `prisma migrate dev --create-only` and edit the SQL. Whether CONCURRENTLY
  can run depends on whether your runner wraps the file in a transaction; if
  it does, give the index its own migration.
- **A page ceiling per operation.** `limit` may go above 100, up to 10,000,
  on an operation with `x-max-page-size-reason` saying who pages through it
  (a batch endpoint another service reads). Without a reason the ceiling is
  100.
- **A generated spec.** The spec lint reads JSON as well as YAML, so a spec
  exported by `@nestjs/swagger` or springdoc can be checked:
  `make check-api SPEC=build/openapi.json`. verify lints the golden spec a
  second time as JSON. Operation extensions come from the generator (Nest:
  `@ApiExtension('x-list', true)`); parameter extensions (`x-filter`,
  `x-sort`) may have to be added by the export script if the generator
  can't emit them.
- **The spec lint fits an existing project.** `--tests=<stack>=<dir>` reads a
  stack's tests from the project's own directory; `--spec-only` checks only
  what the spec declares, for a project that has no contract tests yet. A
  write that needs no deduplication (a POST with no side effects, an upload
  whose repeat is harmless) says so with `x-idempotency: none` and a
  required `x-idempotency-reason`. A POST deduplicated on a field of its
  request is `x-idempotency: natural` (BE-023, see "A POST deduplicated on a
  natural key").

## Node libraries

The TypeScript rules look for the dangerous call, whichever library makes it:

| Rule | What fires | Libraries |
|---|---|---|
| BE-001 | A handler file imports a database library or a repository (a type-only import is fine) | pg, pg-promise, postgres.js, mysql2, better-sqlite3, Prisma, TypeORM, Kysely, Knex, Drizzle, Sequelize, MikroORM, Mongoose, Slonik, Objection |
| BE-002 | SQL text built with `${…}` or `+` handed to a raw entry point | `query`/`execute` (pg, mysql2), Knex `raw`/`whereRaw`/`orderByRaw`/…, Kysely and Drizzle `sql.raw`/`sql.lit`, postgres.js `unsafe`, Sequelize `literal`, TypeORM `where`/`andWhere`/`having`, Prisma `Prisma.raw`/`$queryRawUnsafe`. Tagged templates (`` sql`…` ``, `` $queryRaw`…` ``) bind their values and are fine, typed ones (`` sql<T>`…` ``) included |
| BE-003 | An outbound call with no timeout or AbortSignal | `fetch`; axios (`get`, `post`, …, `axios(config)`, `axios.create`); got (`got(url)`, `got.extend`). Options passed as a variable aren't judged. Test files are exempt |
| BE-005 | An error's `message` or `stack` in the response | Nest exceptions; `res.json/send`, `reply.send`, `c.json` (Express, Fastify, Koa, Hono) |
| BE-006 | Lock-unsafe DDL in a migration | Kysely and Knex schema builders, Sequelize's queryInterface (ast-grep); SQL files including Prisma's and Drizzle's, and the SQL text in TypeORM's `queryRunner.query`, `knex.raw` and `sequelize.query` (squawk, through `check-sql`) |

BE-001 and BE-005 apply to handler files: Nest controllers, and by default
`routes/`, `handlers/`, `controllers/` directories and `*.routes.ts`,
`*.router.ts`, `*.handler.ts` files. A project whose handlers live elsewhere
lists them in `layers.handlers` in `.style/project.json`; `style check` then
uses those globs. init says when no file matches, so the two rules can't pass
by checking nothing. init also finds TypeORM's `migration/` and Drizzle's
`drizzle/` (by its `meta/_journal.json`) migrations directories.

The contract helpers in `stacks/ts/test/contract.ts` import no web framework.
They talk HTTP to a URL with `fetch`; only the list of served routes, which
`assertRouteCoverage` and `assertRoleCoverage` need (BE-017, BE-019), comes
from the framework: `routesOf(controllers)` for Nest, `routesOfExpress(app)`
for Express 4 and 5 (mounted routers included), and `collectFastifyRoutes(app)`
for Fastify, called before the routes are registered (prefixes included; the
HEAD route Fastify adds for each GET left out). `test/frameworks.test.ts` runs
both assertions against small Express and Fastify apps and shows they catch a
route missing from the spec and a missing role check.

The query budget (BE-008, `assertQueryBudget`) takes any `{ count }` that goes
up once per SQL statement:

- `countingPool()`: a pg Pool counting every statement its clients send, so
  `pool.query`, a transaction on `pool.connect()`, and a library given the pool
  (Kysely's `PostgresDialect`, Drizzle's node-postgres driver) all count.
  (Kysely sends nothing through `pool.query`, so a counter on `pool.query`
  alone sees none of its queries.)
- `kyselyQueryCounter()`: for Kysely on a pool or dialect of its own (PGlite,
  another driver). Pass its `log` to the constructor or, for an instance the
  project builds itself (a `createDatabase(dialect)` the test can't reach
  into), count on a copy: `db.withPlugin(plugin)`.
- `prismaQueryCounter(prisma)`: counts Prisma's SQL statements, not its model
  calls, so the queries an `include` adds count; the client is made with
  `log: [{ emit: "event", level: "query" }]`. A project whose own factory
  doesn't set it builds the client in the test from the same adapter, plus `log`.

`test/counters.test.ts` shows each one failing an N+1 listing and passing a
constant one, on Postgres. Tried on two real codebases: agentsmith's
`findUsage30d` (Kysely on PGlite, through the plugin) sends one query for 1 or
10 rows; Soroban's `listPublished` (Prisma) sends one, and its
`releaseStalePublishing` sends 3 statements for 1 row and 12 for 10, one
`pg_notify` per released job. The template's own Prisma client is generated from
`test/prisma/schema.prisma` before each compile (`npm run generate`).

Tree-sitter parses Kysely's typed tagged template as comparisons
(`sql < string > \`…\``), so BE-002's concatenation branch needs a `+`: a
typed template is not concatenation.

## Support boundaries

What the rules check, and what they don't. **Supported** means rules,
fixtures that prove them and, for Node, a run on real code. **Partial** means
the static rules apply but not everything else. Anything else isn't checked,
and a project shouldn't read silence as a pass.

### Stacks

| Stack | Web | Database | Golden code and contract helpers |
|---|---|---|---|
| Go | Gin | pgx | Supported |
| Python | FastAPI | SQLAlchemy (async) with asyncpg | Supported |
| JVM | Spring Boot web | JDBC (Java; Kotlin gets the style rules) | Supported |
| TypeScript | NestJS | pg, Kysely | Supported |
| TypeScript | Express 5, Fastify | any library in "Node libraries" | Partial: static rules, and route and role coverage (BE-017, BE-019) through `routesOfExpress` / `collectFastifyRoutes` |
| TypeScript | Express 4 | | Partial: as Express 5, but the route reader isn't tested on Express 4 |
| TypeScript | Koa, Hono, tRPC | | Partial: the static rules only, with the handler files listed in `layers.handlers`; no route reader |

Every stack's database is Postgres: BE-006 uses squawk, which parses
Postgres only, and the contract tests run against Postgres. A MySQL project
gets BE-001, BE-002 and BE-007, but not BE-006.

### Node: what each rule doesn't see

| Rule | Not checked |
|---|---|
| All | Plain JavaScript (`.js`, `.mjs`, `.cjs`) and `.tsx`: the ast-grep rules read `.ts` files. (check-sql does read the SQL in `.js` migrations.) |
| BE-001 | `require()` and `import()`; layers other than handler → database; handler files outside the default globs unless `layers.handlers` lists them |
| BE-002 | SQL built into a variable first and passed later (`const q = \`…${x}\`; pool.query(q)`); TypeORM's `select`, `orderBy`, `addSelect`; injection into MongoDB or other non-SQL stores |
| BE-003 | undici's `request`, `http.request`/`https.request`, ky; options passed as a variable; calls on a client made elsewhere (`client.get(url)`), whose timeout is the client's |
| BE-004 | Loggers named other than `logger`, `log`, `console`; secrets under keys that don't look like secrets |
| BE-005 | The whole error sent (`res.json(err)`, `reply.send(err)`); responses outside handler files |
| BE-006 | MySQL; `lock_timeout` is checked only in a declared `function up` (not `export const up = …`, a class method or an object method: TypeORM's comes through squawk when its SQL sets it, Sequelize's isn't checked); schema changes with no migration file (`prisma db push`, `drizzle-kit push`) |
| BE-007 | Migrations whose names don't start with a version (`V3__`, `0012_`, a timestamp), and directories init didn't find: list them in `migrations` in `project.json` |
| BE-008 | The query budget has counters for pg, Kysely and Prisma; none yet for TypeORM, Knex, Drizzle on another driver, Sequelize or MikroORM. A library counted through `countingPool` must be given that pool |
| BE-008–025 | The helpers' data setup is the example domain (orders, regions, payments): a project adapts it. The assertions talk HTTP and need no framework |

Run on two Node codebases: agentsmith (NestJS, pg, Kysely) and Soroban
(NestJS, Prisma, axios). Every finding left after calibration was a real one.

## Turning rules down for a while

A project doesn't have to start with every rule. The contract tests behind
BE-008 to BE-025 are the costly part: the spec lint asks for a test for every
promise the spec makes, and those tests need a database. `rules/levels.json`
sets a rule's level for this project:

```json
{
  "BE-016": { "level": "warn", "reason": "Lists stay internal until the public API ships." },
  "BE-024": { "level": "off", "reason": "One admin, no concurrent tree writes yet.", "until": "2027-03-31" }
}
```

- `error` (the default for a rule not listed): a finding fails the check.
- `warn`: the finding is reported, prefixed `warning:`, and doesn't fail.
- `off`: the rule isn't checked. A test the spec lint would ask for isn't
  asked for, so `make test-db` doesn't run it either: the switch sits where
  the cost starts.

Anything below `error` needs a `reason`. `until` (YYYY-MM-DD) is optional;
after that date the rule is back at `error` and the finding says the level
expired, so "off for now" can't quietly become "off for good". The file is
protected like the rest of `rules/`: an agent can't turn a rule down to get a
gate to pass. [ENFORCEMENT.md](ENFORCEMENT.md) shows each rule's level in the project.

`style level` reads and changes the file, so a person needn't edit JSON:

```bash
style level                                      # the rules turned down, with reason and date
style level --all                                # every rule
style level BE-016 BE-024 warn --reason="…" --for=90d
style level 'BE-02*' off --reason="…" --until=2027-03-31
style level BE-016 error                         # back to the default: the entry goes
style level --baseline                           # from today's findings: each failing rule listed at error
```

`--baseline` regenerates the file the way init writes it: it runs the checks,
lists every failing rule at `error` with its count and no date, drops every
other entry, and lists what it replaced. Nothing is turned down: lowering a
listed rule is the project's decision, and needs a real `--reason` (the count
isn't one). A listed rule's entry goes on `style upgrade` once the rule passes. A glob picks several rules. `warn` and `off` need a reason (an entry that has
one keeps it); `--for=<n>d` counts days from today. The protect hook refuses
`style level` with arguments from an agent, as it refuses any edit to the file.

Every check the template owns reads the levels: the spec lint, the jobs
check, the migration lock, the ast-grep rules (`check-sg.mjs`) and squawk
(`check-sql.mjs`). Neither ast-grep nor squawk reports a finding in a locked
migration: it is applied history that BE-007 forbids editing, so the finding
can't be fixed; the next migration must not repeat it. Each migrations
directory has its own lock: in a project under `.style/locks/`, at the
directory's path; in the template beside the directory, named after it. `--levels=<file>` reads another file. Rules enforced by a native
linter (ESLint, golangci-lint, Ruff, Checkstyle and the rest) are turned off
in that linter's config. `init.mjs` writes the levels for an existing project
from what it measures. The template's own `make verify` ignores the
levels (`--all-rules`), and proves the switch on a fixture: an `off` rule
disappears, a `warn` rule reports without failing, an expired level is back
at `error`, and a level without a reason is refused.

## When a gate keeps failing

Left alone with a failing gate, an agent either keeps editing, each attempt
larger than the last, or lowers the bar until the gate passes. Both are bounded.

**Retries** go through `tooling/scripts/gate.mjs` (`make gate-check`, `gate-verify`,
`gate-test-db`), with limits in [`gate-policy.json`](gate-policy.json):

| Outcome | When | Exit | The agent |
|---|---|---|---|
| `PASS` | the gate passed | 0 | is done; the count resets |
| `FAIL` | code findings | 1 | fixes what they name and runs again |
| `INFRA` | Docker, database or network failed (`infraPatterns`) | 3 | fixes the environment; doesn't edit code; not counted as an attempt |
| `STOP` | `maxAttempts` failures in a row, `sameErrorLimit` identical failures in a row (the last edit changed nothing), or `maxInfraRetries` environment failures | 4 | stops and hands `.gates/escalation.md` to a person |

A failure's signature is its rule ids and the places they point at, with
timings and counts left out, so the same problem looks the same on every run.
A failing run is an attempt only when something was edited since the last one
(the commit, a tracked file's content, an untracked file): the same findings
from an unchanged working tree are reported and not counted, so an agent that
runs the gate again to read its output doesn't stop it. Without git, every
failing run counts.
A stopped gate stays stopped until a person runs `node tooling/scripts/gate.mjs <gate> --reset`.
Every run is appended to `.gates/log.jsonl`. `tooling/scripts/gate.test.mjs` tests all of this (`make test-gate`).

**Lowering the bar** is refused. [`protected.json`](protected.json) lists the
files that define passing: these rules, lint configs, ast-grep rules, fixtures,
the contract test helpers, the scripts and the migration lock.

- In a Claude Code session, the PreToolUse hook in `.claude/settings.json`
  (`tooling/scripts/protect-hook.mjs`) blocks edits to them, including shell commands
  that name one and write. A session started with `STYLE_RULE_CHANGE=1` may
  change them; an agent can't set that for itself.
- In a pull request, `CODEOWNERS` (generated from `protected.json`) requires the
  rules owners' review, and `make check-protected` lists what changed.

A wrong tool version counts as `INFRA` too. Reported as a code failure (a
golangci-lint built with an older Go failing `make check`), it invites the
obvious wrong "fix": lowering `go.mod` to match the tool.

The hook's shell check is a heuristic and other agents don't run Claude Code
hooks, so CODEOWNERS with branch protection is the part that can't be bypassed.

## Why each rule exists

- **STY-001.** Formatting is never discussed. A formatter with almost no
  options means two agents (or two people) produce the same bytes.
- **STY-002.** Sorted imports keep diffs small. Wildcard imports hide where a
  name comes from.
- **STY-003.** One naming scheme per language, the one its ecosystem uses.
- **STY-004.** An agent stuck on a lint error takes the shortest way out: a
  suppression. Requiring a named rule and a reason makes that a visible, reviewable
  decision. This rule protects all the others.
- **STY-005.** A swallowed error turns a failure into wrong data later. Handle
  it, wrap it with context, or return it.
- **STY-006.** Print output has no level, no fields and no request context.
- **STY-007.** Configuration read in one place can be validated at startup and
  listed in one file. Env reads scattered through the code can't.
- **STY-008.** Past ~10 branches a function is hard to test exhaustively.
  Split it.
- **STY-009.** `any` turns the type checker off for everything it touches.
- **STY-010.** A TODO without a ticket is never done.
- **STY-011.** A template string that prints `[object Object]`, a condition
  that is always true, a promise compared with a boolean: the type checker
  already knows these are wrong.
- **STY-012.** `a ? b : c ? d : e` makes the reader rebuild a decision tree
  inline. An if statement, or one function per branch, says it once. Go and
  Kotlin have no ternary, so the rule is for Python, TypeScript and Java.
- **STY-013.** `attempt * 250` says nothing about what 250 is, and the same
  number typed twice drifts apart. A named constant (`RETRY_STEP_MS`) documents
  it and gives it one place to change. 0, 1 and -1 are arithmetic, and a number
  that names itself (a `time.Duration` multiplier, an enum member, a constant's
  own declaration) is fine. Tests and their contract helpers spell out the values
  they check, so the rule is off there. Python's ruff checks only comparisons
  (PLR2004); the other stacks check every use.
- **STY-014.** A switch that misses a case does nothing for it, silently, the day
  the enum grows. Over an enum or a union every value has a case (Go's
  `exhaustive`, typescript-eslint's `switch-exhaustiveness-check`); any other
  switch has a default (Checkstyle `MissingSwitchDefault`). Kotlin's `when`
  expression is already checked by the compiler.
- **STY-015.** `catch (Exception e)` also catches the bug you didn't expect, and
  turns it into whatever the handler does for the error you did. Catch the
  type the call throws. Python's BLE001 lets a handler that re-raises through;
  Checkstyle `IllegalCatch` and detekt `TooGenericExceptionCaught` flag every
  broad catch. Go returns errors and TypeScript can't type a catch, so the
  rule is for Python, Java and Kotlin.

## Changing a rule

1. Edit the lint config or the ast-grep rule, and `rules.json`.
2. Add or update a marked line in that language's `fixtures/violations/`
   (`// expect: ID`, `# expect: ID` or `-- expect: ID` on the line above).
   When you narrow a rule because it flagged good code, add that code too,
   marked `expect-clean: ID`: verify then fails if the false positive returns.
3. Run `make enforcement` to regenerate [ENFORCEMENT.md](ENFORCEMENT.md).
4. Run `make verify`. It fails if a mapped rule has no fixture, if a marker
   doesn't fire, if an `expect-clean` marker does, if an enabled TypeScript
   lint rule has no id, if ENFORCEMENT.md is out of date, or if the golden
   code has any finding.

The checks below are what a rule change gets wrong most often.

### Matching

- **A pattern that never matches fails silently.** ast-grep parses the Go
  pattern `os.Getenv($A)` as a type conversion; the rule matches the
  `call_expression` node and the callee's text instead. Every rule needs a
  fixture that must fail.
- **Match narrowly.** A TODO rule matches comments that start with `TODO`,
  not every comment that mentions it.
- **When golden code is flagged and the code is right, fix the rule.** BE-002
  requires a variable or call in a concatenation, so two constants split over
  lines (`"INSERT …" + " ON CONFLICT …"`) pass. When the finding is right
  (STY-008 on a long function), fix the code.
- **Constant SQL fragments are not injection.** A named constant is a SQL
  fragment and may be concatenated: UPPER_CASE, or in Go a const ending in
  `SQL` (Go names are never all caps). Any other variable, field or call may
  not (BE-002). Python's check is an ast-grep rule rather than Ruff's S608,
  which flags every concatenation and can't tell a constant from input.
- **Tree-sitter can misread a construct.** It parses Kysely's typed tagged
  template (`` sql<string>`…` ``) as comparisons, so BE-002's concatenation
  branch requires a `+`.
- **A layering rule leaves the wiring alone.** Tests and `main` put every
  layer together, so BE-001's depguard rule excludes test files (`!$test`).
- **Style rules fit the framework.** Nest's decorator factories are
  PascalCase consts, its modules are empty decorated classes, and unused
  callback parameters are `_`; STY-003 and `no-extraneous-class` allow all
  three, and the fixtures still violate STY-003.
- **One rule must not recommend what another forbids.** Ruff's `SIM105`
  suggests `contextlib.suppress(Exception)`, which swallows the error like
  `try/except/pass` but escapes `S110`. `SIM105` is off, and an ast-grep rule
  catches `suppress(Exception)`.
- **Some rules need type information.** detekt's `ForbiddenMethodCall` sees
  `println` only with type resolution, so STY-006 in Kotlin is a syntactic
  ast-grep rule.

### Escapes and suppressions

- **An escape hatch needs a test too.** Golden code holds a reasoned
  suppression on a Java method (`// STY-004:`, which sits inside the
  method's `modifiers`), so verify proves the escape works as well as the
  rule. The Kotlin rule has the same shape and no golden suppression yet.
- **A suppression applies to whatever follows it.** Keep a suppression, its
  reason and its declaration together: a declaration inserted between them
  takes the suppression.
- **Prefer types to suppressions.** Local records instead of `Object[][]`
  need no unchecked casts, so no suppressions.

### Tools and their output

- **The linter version is part of the rule set.** golangci-lint v1 rejects
  the v2 config. Every tool version is pinned in
  [`toolchain.json`](toolchain.json), and a type checker is pinned like any
  linter: a new TypeScript can change what "clean" means with no code change.
- **Linters deduplicate by line.** golangci-lint shows one finding per line
  by default, so a formatter finding can hide a lint finding;
  `uniq-by-line: false` turns that off.
- **A build tool can stop before it checks everything.** Spotless stops at
  the Java fixture and never runs the Kotlin check; verify passes
  `--continue` to Gradle.
- **Gradle's `-q` hides test failures.** The JVM run reads the JUnit XML
  reports, not the console.
- **Checkstyle's `${config_loc}` is not where the config file is.** Gradle
  sets it to `config/checkstyle/`; `configDirectory` points at `config/`, so
  ImportControl finds its file.
- **Tools disagree on line numbers.** squawk's JSON lines start at 0, ruff's
  and ast-grep's (after +1) at 1; formatter findings point at the start of a
  hunk. verify normalises them; a new tool needs the same care.
- **A test runner's output contains the rule id even when nothing failed.**
  pytest prints failing source lines, and the source mentions `BE-008`.
  verify matches the assertion line itself (`E AssertionError: BE-008:`, a Go
  `_test.go:N: BE-008:` line, JUnit's `<failure message=…BE-008:`).
- **Never run a formatter over the fixtures.** `fixtures/unformatted` and the
  import-order fixtures are wrong on purpose; `golangci-lint fmt ./...` or
  `ruff format fixtures` "fixes" them, and STY-001/STY-002 stop firing.
  Format through `make fmt`, which formats code and tests and never the fixtures.
- **Build before you list.** Compute a list of compiled tests after the step
  that compiles them, and treat an empty list as an error: `node --test` with
  no files searches the whole directory and runs the `.ts` sources, which
  fail on decorators.
- **A fast TypeScript loader can break the framework.** tsx and Node's type
  stripping emit no decorator metadata, which Nest's dependency injection
  needs. TypeScript tests are compiled with tsc (`tsconfig.test.json`).
- **Mount what the tests read.** The Gradle container mounts the whole repo
  with `stacks/jvm/` as the working directory, because the Java tests read
  `contracts/api/openapi.yaml`.
- **A virtualenv doesn't survive a move.** After moving a Python project,
  recreate `.venv` (`rm -rf .venv && uv sync`); its scripts point at the old
  interpreter path and `uv run` fails with exit 126.

### Broken fixtures and test helpers

- **A broken fixture breaks exactly one rule.** The helpers in Python, TS and
  Java stop at the first failed assertion, so a fixture that breaks two rules
  proves only the first. The check-then-insert fixture for BE-011 compares
  fingerprints, so only its race fails, not BE-012.
- **One broken fixture per check, where assertions stop at the first
  failure.** Go's `t.Errorf` reports every broken check in one run; pytest,
  `node:test` and JUnit stop at the first. Give each later check its own
  variant in which everything before it is right.
- **Read why a fixture fails, not only that it does.** A fixture can fail for
  a reason the rule isn't about, such as a "no default" fixture rejecting its
  own huge default with 400.
- **Test the harness of a broken fixture.** Each region fixture is one
  configurable handler with one check turned off. The same handler with all
  checks on runs too and must pass; otherwise a broken harness makes every
  variant "fail" and proves nothing.
- **A broken fixture puts shared state back.** Every fixture that changes the
  regions tree resets it when it ends, pass or fail, so the next stack's
  golden tests don't fail for a reason that has nothing to do with them.
- **A sequential test can't prove a concurrency rule.** Only firing the
  retries at once (a start barrier, then all requests) exposes
  check-then-insert. The fixture's pause makes the race certain rather than
  likely, so the proof isn't flaky.
- **A race test needs the window to be real.** Two requests on a local
  database finish in under a millisecond, so a missing lock can pass by luck.
  The fixture widens the window between check and write, and the same window
  with the lock on must pass.
- **A route inventory must see nested routers.** FastAPI keeps an
  `include_router`'d router as a private wrapper in `app.routes`;
  `served_routes()` walks the wrappers. If an upgrade changes them, it finds
  nothing and the coverage check fails loudly, the safe way to break.
- **The rules check the template's own tests.** A controller missing from the
  route-coverage test shows up as BE-017 ("in the spec but not served").

### Databases and concurrency

- **Concurrent requests need their own sessions.** SQLAlchemy forbids
  sharing an `AsyncSession` across concurrent requests; sessions are per
  request (`app/dependencies.py`).
- **Tests that share a database don't run in parallel.** `node --test` runs
  files in parallel processes and `go test ./...` runs packages in parallel;
  the runners use `--test-concurrency=1` and `-p 1`.
- **`ON CONFLICT` names the unique index.** Changing a key's unique columns
  changes every insert that relies on it, golden code and fixtures alike; an
  insert on the old column list fails at run time, not at compile time.
- **Advisory locks are re-entrant within a session.** A leak check that asks
  "can I take the lock?" from the same pool can get the leaking session back
  and pass. The check counts holders in `pg_locks`, which sees every session.
- **A session lock needs a pinned connection.** Lock, work and unlock run on
  one connection (`db.Conn`, `pool.connect()`, a connection-bound session, a
  `SingleConnectionDataSource`). On a pool, the unlock can land on another
  connection, fail silently, and leave the lock behind.
- **A database container is ready later than it says.** On first start the
  Postgres image runs initdb on a temporary socket-only server, and
  `pg_isready` passes against it. `tooling/scripts/db.sh` checks over TCP,
  which only the real server serves.
- **Apply migrations in version order.** A plain glob sorts `V10` before `V2`.
  `tooling/scripts/db.sh` sorts with `sort -V`; any runner of these files
  must do the same.
- **Drivers lie about types.** `pg` returns Postgres `bigint` as a string in
  Node; the TS repository converts at the boundary.

### Requests and responses

- **Name request parameters explicitly in Spring.** Spring binds unnamed
  `@RequestParam`/`@PathVariable` arguments by bytecode parameter names, which
  only `-parameters` keeps. The golden code names them, and the build passes
  `-parameters`.
- **Status codes collide.** FastAPI answers an invalid body with 422, the code
  BE-012 uses for a reused key. The helper expects 422 only on the reused-key
  request, whose body is valid; a client may still tell them apart by the
  error body. Spring 7 calls 422 `HttpStatus.UNPROCESSABLE_CONTENT`.
- **"Absent" needs its own value.** A sentinel such as `-1` for "no depth
  filter" lets `depth=-1` pass as "no filter". Tell absent and invalid apart
  where the request is parsed (or use a nullable type), and test the invalid
  value.
- **A cursor belongs to its order.** A keyset cursor is the last row's sort
  key in that order's direction. Make it opaque and tie it to the order that
  issued it: a bare id or code invites clients to build cursors, and reusing
  one under another sort repeats or skips rows.
- **Parameterized isn't literal.** A bound parameter stops SQL injection, not
  pattern injection: inside LIKE, ILIKE, SIMILAR TO or a regex, the bound
  value is still a pattern. Match user text with a plain substring function,
  or escape the pattern's metacharacters, and test with `_` and `%`.

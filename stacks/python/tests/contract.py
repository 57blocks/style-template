"""Contract test helpers: each proves one property every stack's API must have, and
tooling/scripts/check-api-tests.mjs checks that the tests call the ones each operation in
contracts/api/openapi.yaml needs."""

import asyncio
import os
import re
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from urllib.parse import quote

import yaml
from fastapi import FastAPI
from fastapi.routing import APIRoute
from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine


class QueryCounter:
    """Counts SQL statements sent to Postgres."""

    def __init__(self, engine: AsyncEngine) -> None:
        self.count = 0
        event.listen(engine.sync_engine, "before_cursor_execute", self._on_execute)

    def _on_execute(self, *_args: object) -> None:
        self.count += 1


async def open_session() -> AsyncIterator[tuple[AsyncSession, QueryCounter]]:
    url = os.environ.get("STYLE_TEST_DATABASE_URL")
    if not url:
        raise RuntimeError("BE-008/BE-009 tests need STYLE_TEST_DATABASE_URL (run `make db-up`)")
    engine = create_async_engine(url.replace("postgres://", "postgresql+asyncpg://", 1))
    counter = QueryCounter(engine)
    async with AsyncSession(engine) as session:
        yield session, counter
    await engine.dispose()


async def reset(session: AsyncSession) -> None:
    await session.execute(text("TRUNCATE order_items, orders RESTART IDENTITY CASCADE"))
    await session.commit()


async def assert_query_budget(
    op: str,
    budget: int,
    counter: QueryCounter,
    seed: Callable[[int], Awaitable[None]],
    list_: Callable[[], Awaitable[int]],
) -> None:
    """Fails if `op` sends more statements for 10 rows than for 1 (N+1), or more than budget."""

    async def measure(n: int) -> int:
        await seed(n)
        counter.count = 0
        listed = await list_()
        assert listed == n, (
            f"BE-008: {op} listed {listed} rows after seeding {n}; the test doesn't exercise the "
            "list"
        )
        return counter.count

    one, ten = await measure(1), await measure(10)
    assert ten <= one, (
        f"BE-008: {op} sent {ten} statements for 10 rows and {one} for 1: the count grows "
        "with the rows (N+1). Load related rows in one query (IN :ids) or a join."
    )
    assert one <= budget, f"BE-008: {op} sent {one} statements, over its budget of {budget}"


async def assert_idempotent(
    op: str,
    create: Callable[[str], Awaitable[str]],
    stored: Callable[[str], Awaitable[int]],
) -> None:
    """Fails if repeating `op` with the same idempotency key does anything twice."""
    first, again = await create("key-1"), await create("key-1")
    assert first == again, (
        f"BE-009: repeating {op} with the same idempotency key created a second result ({first}, "
        f"then {again})"
    )
    assert await stored("key-1") == 1, f"BE-009: {op} stored more or less than one row for one key"
    assert await create("key-2") != first, (
        f"BE-009: {op} returned the same result for a different key; the test doesn't exercise "
        "the write"
    )


def body(variant: int) -> dict[str, int]:
    """One of two different createOrder request bodies."""
    return {"customerId": variant + 1}


Send = Callable[[str, str | None, int], Awaitable[tuple[int, str, str]]]
"""send(caller, key, variant) makes one createOrder request as caller (the
X-User-Id header), with Idempotency-Key only when key is not None and the
body body(variant); it returns (status, id, the order's status)."""

ALICE, BOB = "alice", "bob"

MISSING_ID = "999999999"
"""An id no test creates: a hidden row must be answered exactly like this one."""


async def assert_idempotent_endpoint(
    op: str, send: Send, stored: Callable[[str], Awaitable[int]]
) -> None:
    """Fails unless the write endpoint requires Idempotency-Key and passes it
    through, refuses a reused key with another body with 422,
    scopes keys to the caller and survives concurrent retries."""
    status, _, _ = await send(ALICE, None, 0)
    assert 400 <= status <= 499, (
        f"BE-010: {op} without an Idempotency-Key header returned {status}, want 4xx"
    )
    (s1, first, _), (s2, again, _) = (
        await send(ALICE, "http-key-1", 0),
        await send(ALICE, "http-key-1", 0),
    )
    assert s1 < 300 and s2 < 300, f"BE-010: {op} returned {s1} then {s2}, want 2xx"
    assert first == again, (
        f"BE-010: repeating {op} with the same Idempotency-Key header created a second result "
        f"({first}, then {again}); is the header passed to the repository?"
    )
    assert await stored("http-key-1") == 1, (
        f"BE-010: {op} stored more or less than one row for the Idempotency-Key header's value"
    )
    _, other, _ = await send(ALICE, "http-key-2", 0)
    assert other != first, (
        f"BE-010: {op} returned the same result for a different Idempotency-Key; the test "
        "doesn't exercise the write"
    )
    await _assert_body_mismatch(op, send, stored, first)
    await _assert_caller_scope(op, send, first)
    await _assert_concurrent_retries(op, send, stored)


async def _assert_body_mismatch(
    op: str, send: Send, stored: Callable[[str], Awaitable[int]], first: str
) -> None:
    """A reused key with a different body is a client bug, not a retry."""
    status, _, _ = await send(ALICE, "http-key-1", 1)
    assert status == 422, (
        f"BE-012: {op} with a reused Idempotency-Key and a different body returned {status}, "
        "want 422; store a fingerprint of the request with the key and compare it"
    )
    n = await stored("http-key-1")
    assert n == 1, (
        f"BE-012: {op} with a reused key and a different body left {n} rows for the key, want 1"
    )
    _, again, _ = await send(ALICE, "http-key-1", 0)
    assert again == first, (
        f"BE-012: after a mismatched body, {op} with the original body returned {again}, want "
        f"{first}"
    )


async def _assert_caller_scope(op: str, send: Send, alices: str) -> None:
    """Bob reuses Alice's key with another body: he must get his own new
    order, not hers and not a 422 that reveals her key exists."""
    status, bob, _ = await send(BOB, "http-key-1", 1)
    assert status < 300, (
        f"BE-013: {op} as another caller with an Idempotency-Key Alice used returned {status}, "
        "want 2xx; scope keys to the caller"
    )
    assert bob != alices, (
        f"BE-013: {op} as another caller with Alice's Idempotency-Key returned Alice's result "
        f"{bob}; scope keys to the caller"
    )
    _, again, _ = await send(BOB, "http-key-1", 1)
    assert again == bob, (
        f"BE-013: repeating {op} as Bob created a second result ({bob}, then {again})"
    )


CONCURRENT_RETRIES = 10


async def _assert_concurrent_retries(
    op: str, send: Send, stored: Callable[[str], Awaitable[int]]
) -> None:
    """Sends one request CONCURRENT_RETRIES times at once, as a client that
    retries on timeout would: all must succeed with one result and one row."""
    key = "http-key-concurrent"
    results = await asyncio.gather(*(send(ALICE, key, 0) for _ in range(CONCURRENT_RETRIES)))
    failed = [status for status, _, _ in results if status >= 300]
    assert not failed, (
        f"BE-011: {CONCURRENT_RETRIES} concurrent {op} requests with one Idempotency-Key: "
        f"{len(failed)} failed (status {failed}). A retry racing the first request must get its "
        "result, not an error: use INSERT ... ON CONFLICT, not check-then-insert."
    )
    ids = {id_ for _, id_, _ in results}
    assert len(ids) == 1, (
        f"BE-011: {CONCURRENT_RETRIES} concurrent {op} requests with one Idempotency-Key "
        f"returned {len(ids)} different results"
    )
    n = await stored(key)
    assert n == 1, (
        f"BE-011: {CONCURRENT_RETRIES} concurrent {op} requests with one Idempotency-Key stored "
        f"{n} rows, want 1"
    )


async def assert_replay_returns_stored(
    op: str, send: Send, set_status: Callable[[str, str], Awaitable[None]]
) -> None:
    """Fails unless a retried write answers with the order as stored now, not
    as it was created: set_status(id, status) changes the stored order's status
    behind the API's back."""
    key, stored_status = "http-key-replay", "shipped"
    status, first, _ = await send(ALICE, key, 0)
    assert status == 201, (
        f"BE-010: {op} returned {status}, want 201; the test doesn't exercise the write"
    )
    await set_status(first, stored_status)
    _, again, again_stored_status = await send(ALICE, key, 0)
    assert again == first and again_stored_status == stored_status, (
        f"BE-010: retrying {op} returned order {again} with status {again_stored_status!r}, want "
        f"order {first} with its stored status {stored_status!r}: answer a retry with the stored "
        "row"
    )


PROBE_LOCK = 7_204_001
"""The advisory lock of the probe job: an id no real job uses, so it never contends with one."""

PROBE_JOB = "single-flight probe"
"""The probe job's name in failure messages."""

PROBE_OWNER = "single-flight-probe"
"""The owner_id of the order the probe job's work deletes."""


async def seed_probe(session: AsyncSession) -> None:
    """Store the one order the probe job's work deletes."""
    await session.execute(
        text("INSERT INTO orders (status, owner_id) VALUES ('new', :owner)"),
        {"owner": PROBE_OWNER},
    )
    await session.commit()


async def probe_pending(session: AsyncSession) -> int:
    """How many of the probe job's orders are left."""
    result = await session.execute(
        text("SELECT count(*) FROM orders WHERE owner_id = :owner"), {"owner": PROBE_OWNER}
    )
    await session.commit()
    return int(result.scalar_one())


async def assert_single_flight(
    job: str,
    engine: AsyncEngine,
    lock_id: int,
    seed: Callable[[], Awaitable[None]],
    pending: Callable[[], Awaitable[int]],
    run: Callable[[], Awaitable[bool]],
) -> None:
    """A scheduled job takes its advisory lock: while another session
    holds it, a run skips and changes nothing; with it free, the run works; and
    afterwards no session holds it. Checked through pg_locks, not a try-lock:
    advisory locks are re-entrant per session, so a try from the pool can land on
    the session that leaked the lock and succeed."""
    await seed()
    async with engine.connect() as other:
        got = (
            await other.execute(text("SELECT pg_try_advisory_lock(:id)"), {"id": lock_id})
        ).scalar_one()
        assert got, f"BE-015: lock {lock_id} was already held before {job} ran"
        ran = await run()
        assert not ran, (
            f"BE-015: {job} ran while another instance held its advisory lock {lock_id}; "
            "take pg_try_advisory_lock first and skip when it's taken"
        )
        n = await pending()
        assert n == 1, (
            f"BE-015: {job} changed data while another instance held its lock ({n} rows left of 1)"
        )
        await other.execute(text("SELECT pg_advisory_unlock(:id)"), {"id": lock_id})
    assert await run(), f"BE-015: {job} skipped with its lock free"
    n = await pending()
    assert n == 0, f"BE-015: {job} ran but left {n} rows of 1 unprocessed"
    async with engine.connect() as conn:
        holders = (
            await conn.execute(
                text(
                    "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted "
                    "AND ((classid::bigint << 32) | objid::bigint) = :id"
                ),
                {"id": lock_id},
            )
        ).scalar_one()
    assert holders == 0, (
        f"BE-015: {job} finished but its advisory lock {lock_id} is still held by {holders} "
        "session(s): every later run would skip. Unlock on the same connection, even on error"
    )


PageGet = Callable[[str], Awaitable[tuple[int, Sequence[int | str], int | str | None]]]
"""get(query) sends GET ...?query and returns (status, keys, nextAfter): an
integer id or a string code, whatever the list pages by."""

SEED_ROOT = "pg"
"""The region seed_regions puts the others under."""


async def seed_regions(session: AsyncSession, n: int) -> None:
    """Replace the regions tree with n regions a region admin covering SEED_ROOT
    sees: SEED_ROOT itself and n-1 children of it."""
    await session.execute(text("TRUNCATE payments, order_items, orders, regions"))
    await session.execute(
        text("INSERT INTO regions (code, parent) VALUES (:r, NULL)"), {"r": SEED_ROOT}
    )
    await session.execute(
        text(
            "INSERT INTO regions (code, parent)"
            " SELECT :r || '-' || lpad(i::text, 4, '0'), :r FROM generate_series(1, :n - 1) AS i"
        ),
        {"r": SEED_ROOT, "n": n},
    )
    await session.commit()


async def seed_orders(session: AsyncSession, n: int) -> None:
    """Empty the order tables and store n of Alice's orders without items."""
    await reset(session)
    await session.execute(
        text(
            "INSERT INTO orders (status, owner_id) SELECT 'new', :owner FROM generate_series(1, :n)"
        ),
        {"owner": ALICE, "n": n},
    )
    await session.commit()


async def assert_page_bounds(
    op: str,
    max_size: int,
    default_size: int,
    seed: Callable[[int], Awaitable[None]],
    get: PageGet,
) -> None:
    """A list endpoint is paged. With more rows than the maximum page: no
    limit returns the default page size; limit=max returns max; limit above max,
    zero, negative or not a number, and a cursor that can't be one (after=-1) are a
    4xx (not silently "everything"); and following nextAfter with limit=max visits
    every row exactly once and ends."""
    total = max_size + 50
    await seed(total)
    status, ids, _ = await get("")
    assert status == 200 and len(ids) == default_size, (
        f"BE-016: {op} without limit returned {status} with {len(ids)} rows, want 200 with the "
        f"default page of {default_size}; never return the whole table by default"
    )
    status, ids, _ = await get(f"limit={max_size}")
    assert status == 200 and len(ids) == max_size, (
        f"BE-016: {op} with limit={max_size} returned {status} with {len(ids)} rows, want 200 "
        f"with {max_size}"
    )
    for q in (f"limit={max_size + 1}", "limit=0", "limit=-1", "limit=abc", "after=-1"):
        status, ids, _ = await get(q)
        assert 400 <= status <= 499, (
            f"BE-016: {op} with {q} returned {status} with {len(ids)} rows, want 4xx; "
            f"reject a page outside 1..{max_size} and a cursor the list didn't issue"
        )
    seen: set[int | str] = set()
    query = f"limit={max_size}"
    for _ in range(total // max_size + 2):
        status, ids, next_after = await get(query)
        assert status == 200, f"BE-016: {op} with {query} returned {status} while paging"
        dup = seen.intersection(ids)
        assert not dup, (
            f"BE-016: paging {op} returned rows {sorted(dup)} twice; the cursor must move past "
            "every row"
        )
        seen.update(ids)
        if next_after is None:
            break
        query = f"limit={max_size}&after={quote(str(next_after))}"
    assert len(seen) == total, (
        f"BE-016: following nextAfter through {op} visited {len(seen)} of {total} rows"
    )


PATH_PARAM = re.compile(r"{[^}]+}")
"""A path parameter in a route or spec path, such as {code}."""


def _operation_key(method: str, path: str) -> str:
    """'METHOD /path' with every path parameter written {}, so a route and its spec
    operation match whatever they name the parameters."""
    return f"{method.upper()} {PATH_PARAM.sub('{}', path)}"


def _concrete_path(path: str) -> str:
    """path with every parameter filled in, to send a request to it."""
    return PATH_PARAM.sub("1", path)


def _spec_operations(spec_file: str) -> dict[str, tuple[bool, list[str]]]:
    """_operation_key → (needs a caller, x-roles)."""
    with open(spec_file) as f:
        doc = yaml.safe_load(f)
    out = {}
    for path, methods in doc["paths"].items():
        for method, op in methods.items():
            security = op.get("security", doc.get("security"))
            out[_operation_key(method, path)] = (
                bool(security),
                list(op.get("x-roles", [])),
            )
    return out


async def assert_route_coverage(
    spec_file: str,
    routes: list[tuple[str, str]],
    anonymous: Callable[[str, str], Awaitable[int]],
) -> None:
    """The app serves only what the spec lists, and guards it: every
    served (method, path) is an operation in spec_file, every operation is served,
    and every operation that needs a caller answers an anonymous request with 401.
    routes is what the app really registered; anonymous(method, path) sends a
    request without credentials and returns the status."""
    ops = _spec_operations(spec_file)
    served = set()
    problems = []
    for method, path in routes:
        key = _operation_key(method, path)
        served.add(key)
        if key not in ops:
            problems.append(
                f"{key} is served but is not in {spec_file}: document it, with its security, or "
                "remove it"
            )
        if ops.get(key, (True, []))[0]:
            status = await anonymous(method, _concrete_path(path))
            if status != 401:
                problems.append(
                    f"{method} {path} answered an anonymous request with {status}, want 401"
                )
    problems += [
        f"{key} is in {spec_file} but the app doesn't serve it" for key in ops if key not in served
    ]
    assert not problems, "BE-017: " + "; ".join(problems)


async def assert_owner_scoped(
    op: str,
    create: Callable[[str], Awaitable[str]],
    probe: Callable[[str, str], Awaitable[tuple[int, bool]]],
) -> None:
    """An operation never shows one caller another's data. Alice creates a
    resource and must see it; Bob must not, and his answer for her id must equal his
    answer for an id that doesn't exist, so he can't learn that it does."""
    id_ = await create(ALICE)
    status, sees = await probe(ALICE, id_)
    assert status < 300 and sees, (
        f"BE-018: {op} as the owner returned {status} without her resource {id_}; "
        "the test doesn't exercise the operation"
    )
    bob_status, bob_sees = await probe(BOB, id_)
    assert not bob_sees, (
        f"BE-018: {op} as another caller returned the owner's resource {id_}; filter by the caller"
    )
    missing, _ = await probe(BOB, MISSING_ID)
    assert bob_status == missing, (
        f"BE-018: {op} as another caller answered {bob_status} for the owner's id but {missing} "
        "for a missing one: the difference tells him the id exists; answer both the same (404)"
    )


def served_routes(app: FastAPI) -> list[tuple[str, str]]:
    """Every (method, path) the app serves, including routers added with
    include_router. FastAPI 0.168 keeps those as wrappers in app.routes (with the
    real router in `original_router`), not as APIRoutes, so reading app.routes
    alone misses them all. That wrapper is private: if a FastAPI upgrade renames
    it, this walk finds nothing and assert_route_coverage fails loudly (every
    operation "not served"), which is the safe way to break."""
    out: list[tuple[str, str]] = []

    def walk(routes: list[object], prefix: str) -> None:
        for r in routes:
            if isinstance(r, APIRoute):
                out.extend((m, prefix + r.path) for m in r.methods)
            elif hasattr(r, "original_router"):
                ctx = getattr(r, "include_context", None)
                walk(r.original_router.routes, prefix + (getattr(ctx, "prefix", "") or ""))

    walk(app.routes, "")
    return out


async def assert_role_coverage(
    spec_file: str,
    routes: list[tuple[str, str]],
    authed: Callable[[str, str, list[str]], Awaitable[int]],
) -> None:
    """Every route enforces exactly the roles the spec lists in x-roles.
    For each protected operation: a caller with no roles gets 403 when x-roles is
    non-empty, and doesn't when it is empty; a caller holding the roles gets
    neither 401 nor 403. authed(method, path, roles) sends as a signed-in caller."""
    ops = _spec_operations(spec_file)
    problems = []
    for method, path in routes:
        protected, roles = ops.get(_operation_key(method, path), (False, []))
        if not protected:
            continue
        concrete = _concrete_path(path)
        without = await authed(method, concrete, [])
        if roles and without != 403:
            problems.append(
                f"{method} {path} requires {roles} but a caller without them got {without}, want "
                "403"
            )
        if not roles and without == 403:
            problems.append(
                f"{method} {path} refused a caller with 403 though its x-roles is empty"
            )
        with_roles = await authed(method, concrete, roles)
        if with_roles in (401, 403):
            problems.append(f"{method} {path} refused a caller holding {roles} with {with_roles}")
    assert not problems, "BE-019: " + "; ".join(problems)


async def assert_row_scoped(
    op: str,
    create: Callable[[str], Awaitable[str]],
    probe: Callable[[list[str], str], Awaitable[tuple[int, bool]]],
) -> None:
    """An operation shows only rows whose scope attribute lies in the caller's scope:
    one of the caller's values, or below one of them in the hierarchy
    (eu → eu-west, eu-central; us → us-east). A row in eu-west is visible to callers
    scoped to eu-west, eu (its parent) and [us, eu-west] (any of several); it stays
    hidden from eu-central, us, an unknown region and a caller with no scope, and a
    row in eu stays hidden from eu-west (scope reaches down, never up). Hidden
    answers equal the answer for a row that doesn't exist."""
    row = await create("eu-west")
    for scopes, why in (
        (["eu-west"], "the row's own region"),
        (["eu"], "the parent region: a scope includes its sub-regions"),
        (["us", "eu-west"], "several regions: check every one, not just the first"),
    ):
        status, sees = await probe(scopes, row)
        assert status < 300 and sees, (
            f"BE-020: {op} hid row {row} (region eu-west) from a caller scoped to {scopes} "
            f"({why}); got {status}"
        )
    parent_row = await create("eu")
    for scopes, id_, why in (
        (["eu-central"], row, "a sibling region"),
        (["us"], row, "another region"),
        (["eu-west-9"], row, "an unknown region"),
        ([], row, "no scope at all: a missing claim must mean nothing, not everything"),
        (["eu-west"], parent_row, "a sub-region of the row's region: scope reaches down, never up"),
    ):
        status, sees = await probe(scopes, id_)
        assert not sees, f"BE-020: {op} showed row {id_} to a caller scoped to {scopes} ({why})"
        missing, _ = await probe(scopes, MISSING_ID)
        assert status == missing, (
            f"BE-020: {op} answered a caller scoped to {scopes} {status} for row {id_} but "
            f"{missing} for a missing one: the difference reveals the row"
        )


async def reset_regions(session: AsyncSession) -> None:
    """Restore the seed regions tree (migration V9)."""
    # orders reference regions (orders_region_fkey), so they go too.
    await session.execute(text("TRUNCATE payments, order_items, orders, regions"))
    await session.execute(
        text("INSERT INTO regions (code, parent) VALUES ('eu', NULL), ('us', NULL)")
    )
    await session.execute(
        text(
            "INSERT INTO regions (code, parent) VALUES ('eu-west', 'eu'), ('eu-central', 'eu'), "
            "('us-east', 'us')"
        )
    )
    await session.commit()


class RegionAPI:
    """What the region contracts need from a stack. send(method, code, parent or None,
    scopes) makes a request as a region admin and returns the status; parent(code)
    reads (parent, exists) from the database; add_order(region) files an order."""

    def __init__(
        self,
        send: Callable[[str, str, str | None, list[str]], Awaitable[int]],
        parent: Callable[[str], Awaitable[tuple[str | None, bool]]],
        add_order: Callable[[str], Awaitable[None]],
    ) -> None:
        self.send, self.parent, self.add_order = send, parent, add_order


async def assert_tree_integrity(put_op: str, delete_op: str, api: RegionAPI) -> None:
    """Writes keep the tree a tree, as an admin covering eu: moving a region
    under its own child or itself is 409; deleting a region with sub-regions or
    orders is 409; refused writes change nothing."""
    eu = ["eu"]
    s = await api.send("PUT", "eu-west-a", "eu-west", eu)
    assert s == 201, (
        f"BE-021: {put_op} of eu-west-a under eu-west returned {s}, want 201; can't set up the tree"
    )
    for code, parent, was, why in (
        ("eu-west", "eu-west-a", "eu", "under its own child"),
        ("eu-west-a", "eu-west-a", "eu-west", "under itself"),
    ):
        s = await api.send("PUT", code, parent, eu)
        assert s == 409, (
            f"BE-021: {put_op} moving {code} {why} returned {s}, want 409: a region can't be its "
            "own ancestor"
        )
        now, _ = await api.parent(code)
        assert now == was, f"BE-021: the refused {put_op} moved {code} to {now!r} anyway"
    s = await api.send("DELETE", "eu-west", None, eu)
    assert s == 409, (
        f"BE-021: {delete_op} of eu-west, which has a sub-region, returned {s}, want 409"
    )
    await api.add_order("eu-west-a")
    s = await api.send("DELETE", "eu-west-a", None, eu)
    assert s == 409, f"BE-021: {delete_op} of eu-west-a, which has an order, returned {s}, want 409"
    for code in ("eu-west", "eu-west-a"):
        _, ok = await api.parent(code)
        assert ok, f"BE-021: the refused {delete_op} deleted {code} anyway"


async def assert_scoped_writes(put_op: str, delete_op: str, api: RegionAPI) -> None:
    """A region admin writes only strictly below the regions they cover, as an
    admin covering eu-west: writes outside the subtree, to the covered region itself,
    or by a caller covering nothing are 404 (like a missing region) and change nothing."""
    west = ["eu-west"]
    s = await api.send("PUT", "eu-west-b", "eu-west", west)
    assert s < 300, (
        f"BE-022: {put_op} of eu-west-b under eu-west by its admin returned {s}; the test "
        "doesn't exercise the write"
    )
    for method, code, parent, scopes, want_parent, why in (
        ("PUT", "eu-central-b", "eu-central", west, None, "creating under a sibling region"),
        ("PUT", "eu-x", "eu", west, None, "creating under the covered region's parent"),
        ("PUT", "eu-west", "eu-central", west, "eu", "moving the covered region itself"),
        ("PUT", "eu-west-b", "eu-central", west, "eu-west", "moving a region out of the subtree"),
        ("DELETE", "eu-west", None, west, "eu", "deleting the covered region itself"),
        ("DELETE", "us-east", None, west, "us", "deleting another subtree's region"),
        ("PUT", "eu-west-c", "eu-west", [], None, "a caller covering no region"),
    ):
        s = await api.send(method, code, parent, scopes)
        assert s == 404, (
            f"BE-022: {method} {code} by a caller covering {scopes} ({why}) returned {s}, want 404"
        )
        now, ok = await api.parent(code)
        assert (now, ok) == (want_parent, want_parent is not None), (
            f"BE-022: the refused {method} {code} ({why}) changed the tree: parent now {now!r} "
            f"(exists {ok})"
        )


async def assert_naturally_idempotent(put_op: str, delete_op: str, api: RegionAPI) -> None:
    """A PUT and a DELETE can be repeated: the same PUT twice gives one region
    with the same parent (201, then 200); a repeated DELETE is 404, not an error."""
    eu = ["eu"]
    first, again = (
        await api.send("PUT", "eu-west-n", "eu-west", eu),
        await api.send("PUT", "eu-west-n", "eu-west", eu),
    )
    assert (first, again) == (201, 200), (
        f"BE-023: repeating {put_op} returned {first} then {again}, want 201 then 200"
    )
    now, ok = await api.parent("eu-west-n")
    assert ok and now == "eu-west", (
        f"BE-023: after repeating {put_op}, eu-west-n has parent {now!r} (exists {ok})"
    )
    d1, d2 = (
        await api.send("DELETE", "eu-west-n", None, eu),
        await api.send("DELETE", "eu-west-n", None, eu),
    )
    assert (d1, d2) == (204, 404), (
        f"BE-023: repeating {delete_op} returned {d1} then {d2}, want 204 then 404"
    )
    _, ok = await api.parent("eu-west-n")
    assert not ok, f"BE-023: eu-west-n still exists after {delete_op}"


async def _reaches_root(api: RegionAPI, code: str) -> bool:
    """Whether walking up from code ends at a top-level region; a cycle never does."""
    for _ in range(10):
        parent, ok = await api.parent(code)
        if not ok:
            return False
        if parent is None:
            return True
        code = parent
    return False


async def assert_concurrent_tree_writes(put_op: str, delete_op: str, api: RegionAPI) -> None:
    """Racing writes can't break the tree, as an admin covering eu, over a
    few rounds: two regions moved under each other at the same moment (at most one
    succeeds, no cycle remains), and a region deleted while a child is created under
    it (no orphan, no 5xx: the losing request gets 404 or 409)."""
    eu = ["eu"]
    for i in range(3):
        a, b = f"eu-west-r{i}a", f"eu-west-r{i}b"
        await api.send("PUT", a, "eu-west", eu)
        await api.send("PUT", b, "eu-west", eu)
        moves = await asyncio.gather(api.send("PUT", a, b, eu), api.send("PUT", b, a, eu))
        assert not (moves[0] < 300 and moves[1] < 300), (
            f"BE-024: racing {put_op} of {a} under {b} and {b} under {a} both succeeded ({moves}); "
            "check and write inside one tree lock"
        )
        assert await _reaches_root(api, a) and await _reaches_root(api, b), (
            f"BE-024: racing {put_op} left a cycle between {a} and {b}"
        )
        c, child = f"eu-west-r{i}c", f"eu-west-r{i}c1"
        await api.send("PUT", c, "eu-west", eu)
        both = await asyncio.gather(api.send("DELETE", c, None, eu), api.send("PUT", child, c, eu))
        _, child_exists = await api.parent(child)
        assert not child_exists or await _reaches_root(api, child), (
            f"BE-024: racing {delete_op} and {put_op} left {child} orphaned"
        )
        statuses = [*moves, *both]
        assert all(s < 500 for s in statuses), (
            f"BE-024: racing tree writes answered {statuses}; a lost race is 404 or 409, never 5xx"
        )


async def assert_root_region_writes(
    put_op: str,
    delete_op: str,
    put_root: Callable[[str], Awaitable[int]],
    delete_root: Callable[[str], Awaitable[int]],
    api: RegionAPI,
) -> None:
    """Creating and deleting top-level regions keeps the tree valid. put_root and
    delete_root send PUT or DELETE for code as a region-root-admin and return the
    status. A new root is 201, a repeat 200; deleting an empty root is 204, then 404.
    A code that exists under a parent is 409 on create and stays where it
    is; deleting a sub-region through the root endpoint is 404 and deletes nothing;
    deleting a root with sub-regions or orders is 409. An invalid code is
    400. Racing a root creation against a region admin creating the same code, two
    root creations, and a root deletion against a child being created under it,
    each end with one region, created once, no orphan and no 5xx."""
    first = await put_root("apac")
    assert first == 201, f"BE-023: {put_op} of a new root apac returned {first}, want 201"
    again = await put_root("apac")
    assert again == 200, (
        f"BE-023: repeating {put_op} of apac returned {again}, want 200: a repeat changes nothing"
    )
    assert await api.parent("apac") == (None, True), (
        f"BE-023: after {put_op} apac is not a top-level region"
    )
    moved = await put_root("eu-west")
    assert moved == 409, (
        f"BE-021: {put_op} of eu-west, which exists under eu, returned {moved}, want 409: "
        "create-only, never move a region to the top"
    )
    parent, _ = await api.parent("eu-west")
    assert parent == "eu", f"BE-021: the refused {put_op} moved eu-west to parent {parent!r}"
    bad = await put_root("Not_A_Code")
    assert bad == 400, f"{put_op} of an invalid code returned {bad}, want 400"
    await _assert_root_deletes(delete_op, put_root, delete_root, api)
    for i in range(3):
        await _race_root(put_op, put_root, api, i)
        await _race_root_delete(delete_op, put_root, delete_root, api, i)


async def _assert_root_deletes(
    delete_op: str,
    put_root: Callable[[str], Awaitable[int]],
    delete_root: Callable[[str], Awaitable[int]],
    api: RegionAPI,
) -> None:
    gone = await delete_root("apac")
    assert gone == 204, f"BE-023: {delete_op} of the empty root apac returned {gone}, want 204"
    again = await delete_root("apac")
    assert again == 404, f"BE-023: repeating {delete_op} of apac returned {again}, want 404"
    await put_root("ap-o")
    await api.add_order("ap-o")
    for code, why in (("eu", "it has sub-regions"), ("ap-o", "it has orders")):
        status = await delete_root(code)
        assert status == 409, f"BE-021: {delete_op} of {code} returned {status}, want 409: {why}"
        assert (await api.parent(code))[1], f"BE-021: the refused {delete_op} deleted {code} anyway"
    sub = await delete_root("us-east")
    assert sub == 404, (
        f"BE-021: {delete_op} of us-east, a sub-region, returned {sub}, want 404: "
        "the root endpoint deletes only top-level regions"
    )
    assert (await api.parent("us-east"))[1], f"BE-021: {delete_op} deleted the sub-region us-east"


async def _race_root(
    put_op: str, put_root: Callable[[str], Awaitable[int]], api: RegionAPI, i: int
) -> None:
    code, twin = f"ap-r{i}", f"ap-t{i}"
    mixed = list(await asyncio.gather(put_root(code), api.send("PUT", code, "eu", ["eu"])))
    twins = list(await asyncio.gather(put_root(twin), put_root(twin)))
    assert mixed.count(201) == 1, (
        f"BE-024: racing {put_op} and putRegion of {code} created it {mixed.count(201)} times "
        f"({mixed}), want once"
    )
    assert twins.count(201) == 1, (
        f"BE-024: racing {put_op} of {twin} against itself created it {twins.count(201)} times "
        f"({twins}), want once"
    )
    assert all(s < 500 for s in mixed + twins), (
        f"BE-024: racing {put_op} answered {mixed + twins}; a lost race is 200, 404 or 409, "
        "never 5xx"
    )


async def _race_root_delete(
    delete_op: str,
    put_root: Callable[[str], Awaitable[int]],
    delete_root: Callable[[str], Awaitable[int]],
    api: RegionAPI,
    i: int,
) -> None:
    root, child = f"ap-d{i}", f"ap-d{i}-c"
    await put_root(root)
    got = list(await asyncio.gather(delete_root(root), api.send("PUT", child, root, [root])))
    _, child_exists = await api.parent(child)
    assert not child_exists or await _reaches_root(api, child), (
        f"BE-024: racing {delete_op} of {root} and creating {child} under it left {child} orphaned"
    )
    assert all(s < 500 for s in got), (
        f"BE-024: racing {delete_op} answered {got}; a lost race is 404 or 409, never 5xx"
    )


ListAs = Callable[[list[str], str], Awaitable[tuple[int, list[str], str | None]]]
"""list(scopes, query) sends the list request as a caller covering scopes ([] = none)
and returns (status, keys, nextAfter)."""


async def assert_scoped_filter(
    op: str, param: str, create: Callable[[str], Awaitable[str]], list_: ListAs
) -> None:
    """A hierarchy filter on a row-scoped list narrows the caller's scope and never
    widens it, on the seed tree (eu → eu-west, eu-central; us → us-east).
    With param=<region> the list holds exactly that region's direct sub-regions the
    caller may see: no grandchildren, no siblings outside the scope, nothing under a
    region outside it (answered exactly like a region that doesn't exist), nothing
    for a caller without scope. An invalid value is a 4xx, and paging through a
    filtered list visits each row once."""
    child = await create("eu-west")
    await create(child)  # a grandchild of eu-west, which the filter must leave out

    def q(v: str) -> str:
        return f"{param}={quote(v)}&limit=100"

    _, keys, _ = await list_(["eu"], q("eu-west"))
    assert keys == [child], (
        f"{op} with {param}=eu-west returned {keys}, want only its direct sub-region [{child}]"
    )
    for scopes, value, want, why in (
        (
            ["eu-west"],
            "eu",
            ["eu-west"],
            "a sibling outside the caller's scope (eu-central) must stay hidden",
        ),
        (["eu-west"], "us", [], "the children of a region outside the scope"),
        ([], "eu", [], "a caller without scope sees nothing, filtered or not"),
    ):
        status, keys, _ = await list_(scopes, q(value))
        assert status == 200 and keys == want, (
            f"BE-020: {op} with {param}={value} as a caller covering {scopes} returned {status} "
            f"{keys}, want 200 {want}: {why}"
        )
    hidden, _, _ = await list_(["eu-west"], q("us"))
    missing, _, _ = await list_(["eu-west"], q("zz-none"))
    assert hidden == missing, (
        f"BE-020: {op} answered {hidden} for {param}=us (outside the scope) but {missing} for a "
        "region that doesn't exist: the difference reveals it"
    )
    bad, _, _ = await list_(["eu"], f"{param}=Not_A_Code")
    assert 400 <= bad <= 499, f"{op} with an invalid {param} returned {bad}, want 4xx"
    seen: list[str] = []
    query = f"{param}=eu&limit=1"
    for _ in range(5):
        _, keys, next_after = await list_(["eu"], query)
        seen += keys
        if next_after is None:
            break
        query = f"{param}=eu&limit=1&after={quote(str(next_after))}"
    assert seen == ["eu-central", "eu-west"], (
        f"BE-016: paging {op} with {param}=eu one row at a time visited {seen}, want "
        "['eu-central', 'eu-west']: the cursor must keep the filter"
    )


async def assert_depth_filter(
    op: str, param: str, create: Callable[[str], Awaitable[str]], list_: ListAs
) -> None:
    """A depth filter on a row-scoped list counts levels from the caller's covered
    regions and never widens the scope, on the seed tree (eu → eu-west,
    eu-central; us → us-east) with a child and a grandchild added under eu-west.
    depth=0 is the covered regions; each step adds one level below them; a caller
    covering eu-west never sees its parent or siblings, however deep; a region under
    two covered regions is listed once; a caller without scope sees nothing. A
    negative, too large or non-integer depth, or depth with parent, is a 4xx;
    paging keeps the filter."""
    child = await create("eu-west")
    grandchild = await create(child)
    eu, west = ["eu"], ["eu-west"]
    # The scope cases come first: an assertion failure stops the test, and a leak
    # must be reported as the scope failure it is.
    for scopes, depth, want, tag, why in (
        (
            west,
            1,
            ["eu-west", child],
            "BE-020: ",
            "depth counts down from the covered region; its parent and siblings stay hidden",
        ),
        (
            west,
            10,
            ["eu-west", child, grandchild],
            "BE-020: ",
            "however deep, never above or beside the covered region",
        ),
        (
            ["eu", "eu-west"],
            1,
            ["eu", "eu-central", "eu-west", child],
            "BE-020: ",
            "a region under two covered regions is listed once",
        ),
        ([], 5, [], "BE-020: ", "a caller without scope sees nothing, filtered or not"),
        (eu, 0, ["eu"], "", "depth 0 is the covered regions themselves"),
        (eu, 1, ["eu", "eu-central", "eu-west"], "", "one level below eu"),
        (eu, 2, ["eu", "eu-central", "eu-west", child], "", "two levels below eu"),
        (eu, 3, ["eu", "eu-central", "eu-west", child, grandchild], "", "three levels below eu"),
        (["eu-west", "us"], 0, ["eu-west", "us"], "", "every covered region is a starting point"),
    ):
        status, keys, _ = await list_(scopes, f"{param}={depth}&limit=100")
        assert status == 200 and keys == want, (
            f"{tag}{op} with {param}={depth} as a caller covering {scopes} returned {status} "
            f"{keys}, want 200 {want}: {why}"
        )
    for bad in (f"{param}=-1", f"{param}=11", f"{param}=abc", f"{param}=1&parent=eu"):
        status, _, _ = await list_(eu, bad)
        assert 400 <= status <= 499, f"{op} with {bad} returned {status}, want 4xx"
    seen: list[str] = []
    query = f"{param}=1&limit=1"
    for _ in range(6):
        _, keys, next_after = await list_(eu, query)
        seen += keys
        if next_after is None:
            break
        query = f"{param}=1&limit=1&after={quote(str(next_after))}"
    assert seen == ["eu", "eu-central", "eu-west"], (
        f"BE-016: paging {op} with {param}=1 one row at a time visited {seen}, want "
        "['eu', 'eu-central', 'eu-west']: the cursor must keep the filter"
    )


def _sorted_codes(rows: list[tuple[str, str]], sort: str) -> list[str]:
    """Order (code, parent) rows the way listRegions' sort does: by code, or by parent
    then code; a leading '-' reverses the whole order."""
    by_parent = sort.lstrip("-") == "parent"
    key = (lambda r: (r[1], r[0])) if by_parent else (lambda r: r[0])
    return [code for code, _ in sorted(rows, key=key, reverse=sort.startswith("-"))]


async def assert_sorted_paging(
    op: str, param: str, create: Callable[[str], Awaitable[str]], list_: ListAs
) -> None:
    """Every order of a sortable list pages correctly, on the seed tree with
    two children added under eu-west (so the parent order has ties to break), as a
    caller covering eu and us. Each of code, -code, parent and -parent returns the rows
    in that order, and following nextAfter two rows at a time visits the same rows in
    the same order, each once. No sort means code. An unknown sort, a cursor that isn't
    one, and a cursor from another order are 4xx. Sorting never shows a caller covering
    eu-west more than its subtree, checked first."""
    a, b = await create("eu-west"), await create("eu-west")
    rows = [
        ("eu", ""),
        ("eu-central", "eu"),
        ("eu-west", "eu"),
        ("us", ""),
        ("us-east", "us"),
        (a, "eu-west"),
        (b, "eu-west"),
    ]
    west = [("eu-west", "eu"), (a, "eu-west"), (b, "eu-west")]
    _, keys, _ = await list_(["eu-west"], f"{param}=-parent&limit=100")
    want = _sorted_codes(west, "-parent")
    assert keys == want, (
        f"BE-020: {op} with {param}=-parent as a caller covering ['eu-west'] returned {keys}, "
        f"want {want}: sorting must not widen the scope"
    )
    both = ["eu", "us"]
    for sort in ("code", "-code", "parent", "-parent"):
        want = _sorted_codes(rows, sort)
        _, keys, _ = await list_(both, f"{param}={sort}&limit=100")
        assert keys == want, f"BE-016: {op} with {param}={sort} returned {keys}, want {want}"
        seen: list[str] = []
        query = f"{param}={sort}&limit=2"
        for _ in range(10):
            _, keys, next_after = await list_(both, query)
            seen += keys
            if next_after is None:
                break
            query = f"{param}={sort}&limit=2&after={quote(str(next_after))}"
        assert seen == want, (
            f"BE-016: paging {op} with {param}={sort} two rows at a time visited {seen}, want "
            f"{want}: the cursor must carry the sort key and compare in the sort's direction"
        )
    _, keys, _ = await list_(both, "limit=100")
    assert keys == _sorted_codes(rows, "code"), (
        f"BE-016: {op} without {param} returned {keys}, want code order"
    )
    _, _, first = await list_(both, f"{param}=-code&limit=2")
    assert first is not None, f"BE-016: {op} with {param}=-code&limit=2 returned no nextAfter"
    for q in (
        f"{param}=name",
        f"{param}=code&after=not-a-cursor",
        f"{param}=code&limit=2&after={quote(str(first))}",
    ):
        status, _, _ = await list_(both, q)
        assert 400 <= status <= 499, (
            f"BE-016: {op} with {q} returned {status}, want 4xx: a cursor works only with the "
            "order that issued it"
        )


async def assert_search_filter(
    op: str, param: str, create: Callable[[str], Awaitable[str]], list_: ListAs
) -> None:
    """A keyword search matches literally and stays in scope, on the seed tree with two
    children added under eu-west, as a caller covering eu and us. First the scope:
    a caller covering eu-west searching "eu" sees only eu-west and its
    children, and a caller without scope nothing. Then the literal match: "_",
    "%", "e_" and a backslash match no code, because none contains them; a search built
    with LIKE '%' || q || '%' would treat them as wildcards. Then the plain behaviour:
    substrings, case ignored, an empty keyword or one over 30 characters is a 4xx, and
    paging keeps the search."""
    a, b = await create("eu-west"), await create("eu-west")
    both = ["eu", "us"]

    async def check(tag: str, scopes: list[str], keyword: str, want: list[str], why: str) -> None:
        status, keys, _ = await list_(scopes, f"{param}={quote(keyword)}&limit=100")
        assert status == 200 and keys == want, (
            f"{tag}{op} with {param}={keyword!r} as a caller covering {scopes} returned {status} "
            f"{keys}, want 200 {want}: {why}"
        )

    await check(
        "BE-020: ",
        ["eu-west"],
        "eu",
        ["eu-west", a, b],
        "a search stays inside the caller's subtree",
    )
    await check("BE-020: ", [], "eu", [], "a caller without scope finds nothing")
    for k in ("_", "%", "e_", "\\"):
        await check(
            "BE-025: ",
            both,
            k,
            [],
            "no code contains it; the keyword must match literally, not as a LIKE pattern",
        )
    await check("", both, "west", ["eu-west", a, b], "a substring of the code")
    await check("", both, "EAST", ["us-east"], "case is ignored")
    await check("", both, "zzz", [], "nothing matches")
    status, _, _ = await list_(both, f"{param}={'a' * 31}")
    assert 400 <= status <= 499, f"{op} with a 31-character {param} returned {status}, want 4xx"
    status, _, _ = await list_(both, f"{param}=")
    assert 400 <= status <= 499, f"{op} with an empty {param} returned {status}, want 4xx"
    seen: list[str] = []
    query = f"{param}=eu&limit=2"
    for _ in range(10):
        _, keys, next_after = await list_(both, query)
        seen += keys
        if next_after is None:
            break
        query = f"{param}=eu&limit=2&after={quote(str(next_after))}"
    want = ["eu", "eu-central", "eu-west", a, b]
    assert seen == want, (
        f"BE-016: paging {op} with {param}=eu two rows at a time visited {seen}, want {want}"
    )


NaturalSend = Callable[[str, int], Awaitable[tuple[int, str]]]
"""send(key, variant) posts the request with that natural key and returns (status, id)."""


async def assert_natural_key_dedup(
    op: str, send: NaturalSend, stored: Callable[[str], Awaitable[int]]
) -> None:
    """A POST deduplicated on a natural key (x-natural-key) can be repeated safely.
    Variants 0 and 1 differ in a field other than the key. The first request
    creates (201); the same request again returns the same resource (200), nothing new
    stored; the key with another body is refused (409 or 422); ten concurrent first
    requests with a new key create it once, all 2xx with one id; another key is another
    resource."""
    status, first_id = await send("nk-1", 0)
    assert status == 201 and first_id, (
        f"BE-023: {op} with a new key returned {status} {first_id!r}, want 201 with an id"
    )
    status, again_id = await send("nk-1", 0)
    assert status == 200 and again_id == first_id, (
        f"BE-023: repeating {op} returned {status} with id {again_id!r}, want 200 with the same id "
        f"{first_id!r}: a repeat is the same resource, not an error or a new one"
    )
    status, _ = await send("nk-1", 1)
    assert status in (409, 422), (
        f"BE-023: {op} with a used key and another body returned {status}, want 409 or 422"
    )
    assert await stored("nk-1") == 1, (
        f"BE-023: after repeats of {op}, the key is stored more than once"
    )
    got = await asyncio.gather(*(send("nk-2", 0) for _ in range(10)))
    ids = {i for _, i in got}
    assert all(s in (200, 201) for s, _ in got) and len(ids) == 1, (
        f"BE-023: 10 concurrent {op} with one key answered {got}; want 2xx and one id: "
        "a lost race returns the winner's resource"
    )
    created = sum(1 for s, _ in got if s == 201)
    count = await stored("nk-2")
    assert created == 1 and count == 1, (
        f"BE-023: 10 concurrent {op} with one key created {created} and stored {count} rows, "
        "want 1 and 1"
    )
    _, next_id = await send("nk-3", 0)
    assert next_id != first_id, (
        f"BE-023: {op} with another key returned the first resource {first_id!r}"
    )

"""Runs the row-scope contract against five broken support lookups, each getting
one part of BE-020 wrong. `make verify` requires every one to FAIL with BE-020."""

from collections.abc import Awaitable, Callable

import pytest
from fastapi import Depends, FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api.auth import ROLE_SUPPORT, Regions, require_caller, require_role
from app.repositories.order_repository import FIND_IN_REGION_SQL, OrderRepository
from tests.contract import ALICE, QueryCounter, assert_row_scoped, reset

IN_SCOPE = FIND_IN_REGION_SQL
ANY = "SELECT id FROM orders WHERE id = :id"
EXACT = "SELECT id FROM orders WHERE id = :id AND region = ANY(CAST(:regions AS text[]))"
UPWARDS = (
    "WITH RECURSIVE scope(code) AS ("
    " SELECT code FROM regions WHERE code = ANY(CAST(:regions AS text[]))"
    " UNION SELECT r.parent FROM regions r JOIN scope s ON r.code = s.code WHERE r.parent IS NOT NULL)"
    " SELECT id FROM orders WHERE id = :id AND region IN (SELECT code FROM scope)"
)

# Each variant picks the SQL and the regions it passes, from the caller's regions.
VARIANTS: dict[str, Callable[[list[str]], tuple[str, list[str]]]] = {
    "ignored": lambda r: (ANY, r),
    "missing_means_all": lambda r: (ANY if not r else IN_SCOPE, r),
    "first_only": lambda r: (IN_SCOPE, r[:1]),
    "exact_only": lambda r: (EXACT, r),
    "wrong_direction": lambda r: (UPWARDS, r),
}


@pytest.mark.parametrize("variant", VARIANTS)
async def test_bad_row_scope(db: tuple[AsyncSession, QueryCounter], variant: str) -> None:
    session, _ = db
    await reset(session)
    maker = async_sessionmaker(session.bind, expire_on_commit=False)
    app = FastAPI()
    pick = VARIANTS[variant]

    @app.get(
        "/support/orders/{order_id}",
        dependencies=[Depends(require_caller), Depends(require_role(ROLE_SUPPORT))],
    )
    async def get(order_id: int, regions: Regions) -> dict[str, object]:
        sql, used = pick(regions)
        async with maker() as s:
            found = (
                await s.execute(text(sql), {"id": order_id, "regions": used})
            ).scalar_one_or_none()
        if found is None:
            raise HTTPException(404)
        return {"id": found, "status": "new"}

    keys = iter(range(1000))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def create(region: str) -> str:
            order = await OrderRepository(session).create(ALICE, f"region-key-{next(keys)}", "fp", 1)
            await session.execute(
                text("UPDATE orders SET region = :r WHERE id = :id"), {"r": region, "id": order.id}
            )
            await session.commit()
            return str(order.id)

        async def probe(scopes: list[str], id_: str) -> tuple[int, bool]:
            headers = {"X-User-Id": "sam", "X-User-Roles": "support"}
            if scopes:
                headers["X-User-Region"] = ",".join(scopes)
            resp = await client.get(f"/support/orders/{id_}", headers=headers)
            return resp.status_code, resp.status_code == 200 and str(resp.json().get("id")) == id_

        check: Callable[..., Awaitable[None]] = assert_row_scoped
        await check("supportGetOrder", create, probe)

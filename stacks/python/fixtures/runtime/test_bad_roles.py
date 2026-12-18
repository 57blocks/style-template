"""Runs the role contract against an app whose admin router checks the caller
but forgets the role: any signed-in caller reads anyone's order. `make verify`
requires it to FAIL with BE-019."""

from collections.abc import AsyncIterator
from pathlib import Path

from fastapi import APIRouter, Depends, FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.api import admin, orders
from app.api.auth import require_caller
from app.dependencies import get_session
from tests.contract import QueryCounter, assert_role_coverage, served_routes

SPEC = str(Path(__file__).resolve().parents[4] / "contracts" / "api" / "openapi.yaml")


async def test_bad_admin_route_without_role(db: tuple[AsyncSession, QueryCounter]) -> None:
    session, _ = db
    maker = async_sessionmaker(session.bind, expire_on_commit=False)

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with maker() as s:
            yield s
            await s.commit()

    no_role = APIRouter(prefix="/admin", dependencies=[Depends(require_caller)])
    no_role.add_api_route("/orders/{order_id}", admin.admin_get_order, methods=["GET"])
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.include_router(orders.router)
    app.include_router(no_role)
    app.dependency_overrides[get_session] = test_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:

        async def authed(method: str, path: str, roles: list[str]) -> int:
            headers = {"X-User-Id": "carol", "X-User-Roles": ",".join(roles)}
            return (await client.request(method, path, headers=headers)).status_code

        await assert_role_coverage(SPEC, served_routes(app), authed)

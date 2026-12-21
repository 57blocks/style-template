from collections.abc import AsyncIterator

import pytest
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.dependencies import get_session
from app.main import create_app
from tests.contract import QueryCounter, open_session


@pytest.fixture
async def db() -> AsyncIterator[tuple[AsyncSession, QueryCounter]]:
    async for pair in open_session():
        yield pair


@pytest.fixture
def sessions(db: tuple[AsyncSession, QueryCounter]) -> async_sessionmaker[AsyncSession]:
    """New sessions on the test database, for requests and for reading back what they
    stored outside the test's own session."""
    session, _ = db
    return async_sessionmaker(session.bind, expire_on_commit=False)


@pytest.fixture
def app(sessions: async_sessionmaker[AsyncSession]) -> FastAPI:
    """The production app on the test database, one session per request as
    app/dependencies.py gives it, so concurrent requests never share one."""

    async def test_session() -> AsyncIterator[AsyncSession]:
        async with sessions() as s:
            yield s
            await s.commit()

    app = create_app()
    app.dependency_overrides[get_session] = test_session
    return app

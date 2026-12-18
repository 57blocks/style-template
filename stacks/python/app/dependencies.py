"""Composition root: builds per-request sessions and services for the routers.

Routers depend on these providers, never on the database (BE-001). Each request
gets its own session, committed when the endpoint returns, so concurrent
requests never share a connection (BE-011).
"""

from collections.abc import AsyncIterator
from functools import lru_cache
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import load_settings
from app.repositories.order_repository import OrderRepository
from app.repositories.payment_repository import PaymentRepository
from app.repositories.region_repository import RegionRepository
from app.services.order_service import OrderService
from app.services.payment_service import PaymentService
from app.services.region_service import RegionService


@lru_cache(maxsize=1)
def sessionmaker() -> async_sessionmaker[AsyncSession]:
    url = load_settings().database_url.replace("postgres://", "postgresql+asyncpg://", 1)
    return async_sessionmaker(create_async_engine(url), expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    async with sessionmaker()() as session:
        yield session
        await session.commit()


def get_order_service(session: Annotated[AsyncSession, Depends(get_session)]) -> OrderService:
    return OrderService(OrderRepository(session))


def get_region_service(session: Annotated[AsyncSession, Depends(get_session)]) -> RegionService:
    return RegionService(RegionRepository(session))


def get_payment_service(session: Annotated[AsyncSession, Depends(get_session)]) -> PaymentService:
    return PaymentService(PaymentRepository(session))

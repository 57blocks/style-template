"""Breaks backend rules on purpose. `# expect: XXX` applies to the next line."""

import logging

import requests
from fastapi import APIRouter, HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

# expect: BE-001
from app.repositories.order_repository import OrderRepository

log = logging.getLogger(__name__)
router = APIRouter()


@router.get("/orders/{status}")
async def by_status(status: str, session: AsyncSession, repo: OrderRepository) -> list[int]:
    # expect: BE-002
    rows = await session.execute(text(f"SELECT id FROM orders WHERE status = '{status}'"))
    return [r.id for r in rows]


@router.post("/login")
async def login(user: str, password: str) -> None:
    # expect: BE-004
    log.info("login attempt", extra={"user": user, "password": password})
    try:
        # expect: BE-003
        requests.post("https://auth.example.com", json={"user": user}).raise_for_status()
    except requests.HTTPError as e:
        # expect: BE-005
        raise HTTPException(status_code=502, detail=str(e)) from e

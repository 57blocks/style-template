"""The only way the service builds outbound HTTP clients (BE-003)."""

import httpx


def new_client(timeout_seconds: float) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(timeout_seconds))

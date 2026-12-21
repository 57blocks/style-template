"""The only way the service builds outbound HTTP clients, so none is built without
a timeout."""

import httpx


def new_client(timeout_seconds: float) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=httpx.Timeout(timeout_seconds))

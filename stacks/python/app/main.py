"""The FastAPI application."""

from fastapi import FastAPI

from app.api import admin, orders, payments, regions, support


def create_app() -> FastAPI:
    # No /docs or /openapi.json: every served route must be in contracts/api/openapi.yaml (BE-017).
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.include_router(orders.router)
    app.include_router(admin.router)
    app.include_router(support.router)
    app.include_router(regions.router)
    app.include_router(regions.root_router)
    app.include_router(payments.router)
    return app

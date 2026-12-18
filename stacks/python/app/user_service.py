"""Golden example for Python code style."""

import logging
from typing import Protocol

from app.config import Settings

log = logging.getLogger(__name__)


class UserStore(Protocol):
    def save(self, name: str) -> None: ...


class UserService:
    def __init__(self, store: UserStore, settings: Settings) -> None:
        self._store = store
        self._settings = settings

    # TODO(USR-42): validate name length against the product spec.
    def create_user(self, name: str) -> None:
        try:
            self._store.save(name)
        except OSError:
            log.exception("save user failed", extra={"user": name})
            raise
        log.info("user created", extra={"user": name})

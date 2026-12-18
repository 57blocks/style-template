from collections.abc import AsyncIterator

import pytest

from tests.contract import QueryCounter, open_session


@pytest.fixture
async def db() -> AsyncIterator[tuple]:
    async for pair in open_session():
        yield pair

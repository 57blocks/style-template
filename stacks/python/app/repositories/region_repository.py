"""Reads and writes the regions tree."""

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

# The advisory lock every write to the regions tree takes first.
REGION_TREE_LOCK = 4815162343


class RegionInUseError(Exception):
    """An order still references the region (orders_region_fkey)."""


# Every region in scope for :regions: each of them and, through the regions table,
# everything below them. Never upwards: a sub-region doesn't see its parent's rows.
# Unknown codes and an empty list give an empty scope.
REGION_SCOPE_SQL = (
    "WITH RECURSIVE scope(code) AS ("
    " SELECT code FROM regions WHERE code = ANY(CAST(:regions AS text[]))"
    " UNION SELECT r.code FROM regions r JOIN scope s ON r.parent = s.code"
    ")"
)

SUBTREE_SQL = REGION_SCOPE_SQL + " SELECT code FROM scope"


# Walks the subtree from :regions counting levels, and stops :depth levels
# down (NULL: no limit); a region reached from two of them is listed once.
# The sort picks one of four fixed orders and the keyset condition that matches it:
# the statement is the same text for every request, so no part of the request
# becomes SQL. parent is '' for a top-level region, so it sorts like any value. The
# search uses strpos, a plain substring test: unlike LIKE, a % or _ in the keyword
# is just a character, never a wildcard.
LIST_SUBTREE_SQL = (
    "WITH RECURSIVE scope(code, parent, depth) AS ("
    " SELECT code, parent, 0 FROM regions WHERE code = ANY(CAST(:regions AS text[]))"
    " UNION ALL SELECT r.code, r.parent, s.depth + 1"
    " FROM regions r JOIN scope s ON r.parent = s.code"
    " WHERE CAST(:depth AS int) IS NULL OR s.depth < CAST(:depth AS int)"
    ") SELECT code, parent FROM ("
    " SELECT DISTINCT code, coalesce(parent, '') AS parent FROM scope"
    " WHERE (CAST(:parent AS text) = '' OR parent = CAST(:parent AS text))"
    " AND (CAST(:search AS text) = '' OR strpos(code, lower(CAST(:search AS text))) > 0)) d"
    " WHERE CAST(:after AS text) = ''"
    " OR (CAST(:sort AS text) = 'code' AND code > :after)"
    " OR (CAST(:sort AS text) = '-code' AND code < :after)"
    " OR (CAST(:sort AS text) = 'parent'"
    " AND (parent, code) > (CAST(:after_parent AS text), :after))"
    " OR (CAST(:sort AS text) = '-parent'"
    " AND (parent, code) < (CAST(:after_parent AS text), :after))"
    " ORDER BY CASE WHEN CAST(:sort AS text) = 'code' THEN code END,"
    " CASE WHEN CAST(:sort AS text) = '-code' THEN code END DESC,"
    " CASE WHEN CAST(:sort AS text) = 'parent' THEN parent END,"
    " CASE WHEN CAST(:sort AS text) = 'parent' THEN code END,"
    " CASE WHEN CAST(:sort AS text) = '-parent' THEN parent END DESC,"
    " CASE WHEN CAST(:sort AS text) = '-parent' THEN code END DESC"
    " LIMIT :limit"
)


class RegionRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def lock_tree(self) -> None:
        """Take the tree lock for the rest of this session's transaction:
        the checks made after it (in scope? a cycle? in use?) and the write that
        follows see a tree nobody else is changing. Two admins moving a and b under
        each other at once would otherwise both pass the cycle check. Tree writes
        are rare, so one lock for the whole tree costs nothing that matters."""
        await self._session.execute(
            text("SELECT pg_advisory_xact_lock(:id)"), {"id": REGION_TREE_LOCK}
        )

    async def subtree(self, regions: list[str]) -> set[str]:
        """regions and every region below them; unknown codes and [] give an empty set."""
        rows = await self._session.execute(text(SUBTREE_SQL), {"regions": regions})
        return {r.code for r in rows}

    async def list_subtree(
        self,
        regions: list[str],
        after: str,
        limit: int,
        parent: str = "",
        depth: int | None = None,
        sort: str = "code",
        after_parent: str = "",
        search: str = "",
    ) -> list[tuple[str, str | None]]:
        """Up to limit (code, parent) of the subtree of regions in sort order, after the
        row (after_parent, after) or from the start when after is '', in one statement:
        keyset paging in the sort's direction, only regions in the caller's subtree.
        With parent, only its direct sub-regions within that subtree; with depth (None:
        any depth), only regions at most that many levels below one of regions; with
        search, only codes containing it. The filters narrow the scope, never widen it.
        The subtree is walked on every page; a regions tree is small enough for that."""
        rows = await self._session.execute(
            text(LIST_SUBTREE_SQL),
            {
                "regions": regions,
                "after": after,
                "limit": limit,
                "parent": parent,
                "depth": depth,
                "sort": sort,
                "after_parent": after_parent,
                "search": search,
            },
        )
        return [(r.code, r.parent or None) for r in rows]

    async def lookup(self, code: str) -> tuple[str | None, bool]:
        """(code's parent, None for a top-level region; whether code exists)."""
        row = (
            await self._session.execute(
                text("SELECT parent FROM regions WHERE code = :code"), {"code": code}
            )
        ).first()
        return (row.parent, True) if row else (None, False)

    async def insert_root(self, code: str) -> None:
        await self._session.execute(
            text("INSERT INTO regions (code, parent) VALUES (:code, NULL)"), {"code": code}
        )

    async def exists(self, code: str) -> bool:
        row = await self._session.execute(
            text("SELECT 1 FROM regions WHERE code = :code"), {"code": code}
        )
        return row.first() is not None

    async def upsert(self, code: str, parent: str) -> bool:
        """Create code under parent, or move it there; True if it was created."""
        row = await self._session.execute(
            text(
                "INSERT INTO regions (code, parent) VALUES (:code, :parent) "
                "ON CONFLICT (code) DO UPDATE SET parent = EXCLUDED.parent "
                "RETURNING (xmax = 0) AS created"
            ),
            {"code": code, "parent": parent},
        )
        return bool(row.scalar_one())

    async def delete(self, code: str) -> None:
        """An order filed into code since in_use looked (orders are written without
        the tree lock) makes the foreign key refuse: RegionInUseError."""
        try:
            await self._session.execute(
                text("DELETE FROM regions WHERE code = :code"), {"code": code}
            )
        except IntegrityError as e:
            raise RegionInUseError(code) from e

    async def in_use(self, code: str) -> bool:
        """Whether code has sub-regions or orders."""
        row = await self._session.execute(
            text(
                "SELECT EXISTS (SELECT 1 FROM regions WHERE parent = :code) "
                "OR EXISTS (SELECT 1 FROM orders WHERE region = :code)"
            ),
            {"code": code},
        )
        return bool(row.scalar_one())

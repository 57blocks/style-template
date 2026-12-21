"""Page bounds every list operation shares; the spec gives each list's limit this
default and maximum."""

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100


class InvalidPageError(Exception):
    """A list query the service refuses: a limit outside 1..MAX_PAGE_SIZE, a cursor
    or filter the operation doesn't accept, or filters that can't be combined."""

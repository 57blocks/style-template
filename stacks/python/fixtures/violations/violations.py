"""Breaks one style rule per marked line, on purpose.

A `# expect: STY-xxx` comment applies to the next line.
"""

# expect: STY-002
import sys, os
from typing import Any


# expect: STY-003
def getUser() -> None:
    pass


def drop_error() -> None:
    try:
        os.remove("x")
    # expect: STY-005
    except Exception:
        pass


def say_hello() -> None:
    # expect: STY-006
    print("hello", sys.argv)


def read_env() -> str | None:
    # expect: STY-007
    return os.getenv("HOME")


# expect: STY-009
def untyped(x: int) -> Any:
    return x


def suppressed() -> None:
    # expect: STY-004
    print("x")  # noqa


# expect: STY-010
# TODO fix this later
def later() -> None:
    pass


# expect: STY-008
def complex_branching(a: int, b: int, c: int) -> int:
    n = 0
    if a > 0:
        if b > 0:
            if c > 0:
                n += 1
            elif c < -10:
                n -= 1
            elif c < -20:
                n -= 2
        elif b < -10:
            for i in range(a):
                if i % 2 == 0 and i % 3 == 0:
                    n += i
                elif i % 5 == 0:
                    n -= i
    elif a < -5:
        n = 7
    return n


def drop_error_quietly() -> None:
    import contextlib

    # expect: STY-005
    with contextlib.suppress(Exception):
        os.remove("x")


def label(n: int) -> str:
    # expect: STY-012
    return "positive" if n > 0 else ("negative" if n < 0 else "zero")


def retry_delay(attempt: int) -> int:
    # expect: STY-013
    if attempt > 5:
        return 0
    return attempt


def load() -> str | None:
    try:
        return os.readlink("x")
    # expect: STY-015
    except:
        return None


def load_or_none() -> str | None:
    try:
        return os.readlink("x")
    # expect: STY-015
    except Exception:
        return None

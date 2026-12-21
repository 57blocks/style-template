# Review rules

[中文版](REVIEW.zh-CN.md)

What a linter can check is in [RULES.md](RULES.md), and `make check` fails on
it. These rules can't be checked by a tool: they need someone who reads the
code. Human reviewers raise them far more often than bugs: names, duplication,
comments, hardcoded values and weak tests.

`style review` (`node tooling/scripts/review.mjs` in the template) prints a
review brief: these rules, the diff against the base branch and the files it
touches. An agent hands the brief to a reviewer with a fresh context (a
subagent that didn't write the code) before it opens or updates a pull request,
then fixes what comes back. Each finding is one line:

```
path/to/file.ts:42 — REV-004 — assert the computed total (1250), not `> 0`
```

A project turns a review rule off in `levels.json` like any other rule, with
a reason; `style review` then leaves it out of the brief.

| Id | Rule |
|---|---|
| REV-001 | Reuse before you add: no second helper, constant or config entry for the same thing |
| REV-002 | A name says what the value is: its unit, whose it is, and what it includes |
| REV-003 | A comment states the non-obvious why, about the code as it is now |
| REV-004 | A test asserts the exact value it can compute, not a bound |
| REV-005 | Fakes and mocks match the real thing: names, signatures and data from its source |
| REV-006 | A test puts the system in the state it is about, instead of faking it at the call |
| REV-007 | Deciding and acting are separate steps; a long function reads as a sequence of named steps |
| REV-008 | Shared code takes its environment as input: no hardcoded environment, network or identifier |

## REV-001: Reuse before you add

Before adding a helper, a constant, a config entry or a type, search the
project's shared code and its dependencies for one that already does it, and
extend that one. Two helpers for the same job drift apart, and the next reader
can't tell which is right.

- **Flag:** a new `formatMoney` beside an existing `formatAmount`; a second
  `PAGE_SIZE = 20` when `DefaultPageSize` exists; a hand-written retry loop where
  the platform client already retries.
- **Fine:** a new helper after the search found nothing, or a variant whose
  difference is the point (and its name says so).

## REV-002: A name says what the value is

A name carries the unit (`timeoutMs`, `feeBps`, `amountUsd`), whose value it is
(`callerRegion`, not `region` beside the order's), and what it includes (a
"pending amount" that also includes fees is a required balance). One term per
concept across the code, taken from the domain's own vocabulary, the API or
spec's words. After a rename, the old name is gone from comments, logs and
tests too.

- **Flag:** `timeout = 30` (seconds? ms?); `total` that includes tax in one place
  and not another; `data`, `info`, `tmp`, single letters outside a loop index.
- **Fine:** a short name in a three-line scope where the type says it all.

## REV-003: A comment states the non-obvious why

One to three lines, saying what the code can't: why this way, which constraint
it meets. It describes the code as it is now: no history ("replaced X", "used
to"), no dates or anecdotes, no plans ("for now", "until we move to Y"), no
rule, ticket or PR ids. A doc comment claims only what the code enforces. Work
left to do is written one way only: a TODO naming its ticket, `TODO(ABC-123):
<what>` (STY-010). A reasoned escape (`// BE-002: <reason>`, `// STY-007:
<reason>`) is a directive the linter reads, not a comment, and keeps its rule
id.

- **Flag:** `// increment i`; `// changed by Sam in March to fix the bug`;
  `// temporary, until the new API`; `// see BE-009`; a doc saying "never null" on a function that
  can return null.
- **Fine:** `// two retries can race: insert with ON CONFLICT DO NOTHING`.

## REV-004: A test asserts the exact value

When a test can compute what the result should be from its inputs, it asserts
that value. A bound (`> 0`, `toBeTruthy`, `not null`) is for a result that truly
is only bounded, not a shortcut past the arithmetic. Expected values come from
the inputs or the source of truth, not copied from a run of the code.

- **Flag:** `expect(total).toBeGreaterThan(0)` after creating two items of 500
  and 750; `assert len(items) > 0` where the test inserted three.
- **Fine:** `expect(total).toBe(1250)`; a bound on a timestamp or a random id.

## REV-005: Fakes match the real thing

A fake, stub or mock has the real method's name and signature, and returns data
shaped like the real one: from the schema, the spec or a recorded response, not
a hand-typed guess. A fake that drifts from the real thing tests code that never
runs.

- **Flag:** a fake repository with `findAll()` when the real one has
  `list(caller, limit, after)`; a stubbed API response missing fields the spec
  requires.
- **Fine:** a fake that implements the real interface, so the compiler keeps it
  in step.

## REV-006: A test puts the system in the state it is about

To test "the order was deleted", delete the order; don't pass `null` where the
order would be. Run the real setup sequence instead of writing its end state by
hand. A tolerance or a timeout is what the real scenario needs; a wide one is a
bug to look at, not a reason to shrink the scenario. Shared state a test
changes is restored after it.

- **Flag:** a "missing customer" test that passes `customer: undefined` into the
  service instead of deleting the row; a sleep of 5 s to make a race pass.
- **Fine:** a test that deletes the row and calls the endpoint.

## REV-007: Deciding and acting are separate steps

A function that gathers data, decides and then acts reads as three named
steps, so the top level is the sequence and each decision can be tested
without its side effect. Each skip or early return says why, in its own log
line. When branches diverge, each gets its own function.

- **Flag:** a 120-line handler that loads, validates, computes the fee, writes
  and notifies in one body; one log line "skipped" for four different reasons.
- **Fine:** `const plan = planSettlement(orders); await applySettlement(plan);`.

## REV-008: Shared code takes its environment as input

Shared code doesn't pick the environment, network, region or tenant; it takes
it as a parameter, and only the entry point that truly needs one value pins it.
Ids, addresses and URLs come from config or one derivation, never as repeated
literals.

- **Flag:** `if (env === "prod")` inside a service; a bucket name or a chain id
  typed in a repository; the same customer id literal in three files.
- **Fine:** `main` reading config once and passing it down.

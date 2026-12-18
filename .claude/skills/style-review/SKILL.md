---
name: style-review
description: Review the current branch against the REV-xxx review rules (rules/REVIEW.md) with a fresh-context reviewer before opening or updating a pull request. Use when work is about to be committed, pushed or opened as a PR, or when asked to self-review.
---

# Review before a pull request

`make check` and the tests catch what a tool can see. Reviewers mostly flag
what it can't: names, duplicated helpers, comments, hardcoded values, weak
tests. Those are the REV-xxx rules, and this review catches them first.

## 1. Pass the gates

Run `make gate-check` (and `make gate-test-db` when the change touches data
access) until they pass. Review code that already passes; don't spend a review
on what a linter reports.

## 2. Get the brief

```bash
make review            # in the template; BASE=<ref> to change the base branch
.style/node_modules/.bin/style review   # in a project set up by style init
```

It prints the review rules this project uses, the touched files and the diff.
If it says there is nothing to review, stop here.

## 3. Review with a fresh context

Start one read-only subagent and give it the whole brief as its task. Don't add
your own summary of the change or what you think is fine: the point is a reader
who didn't write the code. It reports one line per finding:
`path:line — REV-xxx — fix`.

## 4. Fix, then check again

- Apply the fixes that are clearly right.
- Bring to the person anything that changes behaviour, reverses an earlier
  decision, or that you disagree with, with the finding quoted. Don't silently
  skip a finding.
- Run the gates again, then say what was fixed and what was left for the person.

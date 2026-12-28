# One set of verbs for every language, so every agent runs the same commands.
#   make fmt     rewrite code into the house style
#   make check   what CI runs: formatting, lint, custom rules (no rewrite)
#   make verify  self-test of the rules: every rule fires on its fixtures

# Tool versions come from TOOLCHAIN, the one pin, read once per run.
TOOLCHAIN     ?= $(CURDIR)/rules/toolchain.json
pin            = $(shell node -p 'require("$(TOOLCHAIN)")["$(1)"]')
RUFF_VERSION  := $(call pin,ruff)
IMPORT_LINTER := uvx --from import-linter==$(call pin,import-linter) \
                 lint-imports
GRADLE_IMAGE  := $(call pin,gradle-image)
GOLANGCI_LINT ?= golangci-lint
RUFF          ?= uvx ruff@$(RUFF_VERSION)
# Gradle runs in Docker, with the repository mounted and a cache volume.
DOCKER_GRADLE  = docker run --rm -v "$(CURDIR):/w" \
                 -v styletemplate-gradle:/home/gradle/.gradle -w /w/stacks/jvm
GRADLE         = $(DOCKER_GRADLE) $(GRADLE_IMAGE) gradle --no-daemon -q

GATE = node tooling/scripts/gate.mjs
# The project's layout, from rules/project.json (written by init.mjs): which
# stacks it has, where their code is, its migrations, its APIs (`apis`: each
# spec with its contract tests). A spec is hand-written YAML, or JSON a
# generator exports (for example @nestjs/swagger's document, written by a
# script before the check). `make check-api SPEC=<file>` checks one alone.
PROJECT     = node tooling/scripts/lib/project.mjs
STACKS     ?= $(shell $(PROJECT) stacks)
SOURCES    ?= $(shell $(PROJECT) sources)
MIGRATIONS ?= $(shell $(PROJECT) migrations)
TEMPLATE    = $(shell $(PROJECT) template)

.PHONY: fmt fmt-go fmt-python fmt-ts fmt-jvm \
  check check-go check-python check-ts check-jvm \
  check-sg check-db check-api check-jobs \
  db-up db-down test-db test-db-go test-db-python test-db-ts test-db-jvm \
  lock enforcement rule review check-protected \
  gate-check gate-verify gate-test-db test-gate \
  verify verify-fast template-only

# Every verb runs for the stacks the project has (STACKS).
fmt: $(addprefix fmt-,$(STACKS))
fmt-go:
	cd stacks/go && $(GOLANGCI_LINT) fmt ./internal/...
fmt-python:
	cd stacks/python && $(RUFF) format app tests && \
	  $(RUFF) check --fix app tests
fmt-ts:
	cd stacks/ts && npx prettier --write src test && \
	  npx eslint --fix src test
fmt-jvm:
	$(GRADLE) spotlessApply

check: $(addprefix check-,$(STACKS)) check-sg check-db check-api check-jobs

check-go:
	cd stacks/go && $(GOLANGCI_LINT) run ./internal/...
check-python:
	cd stacks/python && $(RUFF) format --check app tests && \
	  $(RUFF) check app tests && \
	  $(IMPORT_LINTER) --contract BE-001
check-ts:
	cd stacks/ts && npm run -s generate >/dev/null && \
	  npx prettier --check src test && \
	  npx tsc --noEmit -p . && \
	  npx tsc --noEmit -p tsconfig.test.json && \
	  npx eslint src test
check-jvm:
	$(GRADLE) styleCheck
check-sg:
	node tooling/scripts/check-sg.mjs
check-db:
	node tooling/scripts/check-sql.mjs
	node tooling/scripts/check-migrations.mjs
check-api:
	node tooling/scripts/check-api-tests.mjs $(SPEC)
check-jobs:
	node tooling/scripts/check-jobs.mjs

# The contract tests, against a local Postgres with test-only credentials.
# Each stack's run writes a report to REPORTS (Gradle keeps its own under
# build/); then BE-026 compares them with rules/tests.lock: a recorded test
# that is gone or skipped fails test-db. GO_TEST_TEXT shows a Go JSON report
# as plain text. JDBC_URL is the same database seen from the Docker network.
DB_URL       = postgres://postgres:postgres@localhost:55432/postgres
DB_LOGIN     = user=postgres&password=postgres
JDBC_URL     = jdbc:postgresql://styletemplate-pg:5432/postgres?$(DB_LOGIN)
REPORTS      = $(CURDIR)/.gates/reports
GO_TEST_TEXT = node $(CURDIR)/tooling/scripts/go-test-text.mjs
db-up:
	tooling/scripts/db.sh up
db-down:
	tooling/scripts/db.sh down
test-db: db-up $(addprefix test-db-,$(STACKS))
	node tooling/scripts/check-tests.mjs
test-db-go:
	mkdir -p $(REPORTS) && cd stacks/go && \
	  STYLE_TEST_DATABASE_URL=$(DB_URL) \
	  go test -json -p 1 -count=1 ./internal/... > $(REPORTS)/go.jsonl; \
	  s=$$?; $(GO_TEST_TEXT) $(REPORTS)/go.jsonl; exit $$s
test-db-python:
	mkdir -p $(REPORTS) && cd stacks/python && \
	  STYLE_TEST_DATABASE_URL=$(DB_URL) \
	  uv run -q pytest -q tests --junitxml=$(REPORTS)/python.xml
test-db-ts:
	mkdir -p $(REPORTS) && cd stacks/ts && \
	  npm run -s generate >/dev/null && \
	  npx tsc -p tsconfig.test.json && \
	  STYLE_TEST_DATABASE_URL=$(DB_URL) node --test --test-concurrency=1 \
	    --test-reporter=spec --test-reporter-destination=stdout \
	    --test-reporter=junit --test-reporter-destination=$(REPORTS)/ts.xml \
	    dist-test/test/*.test.js
test-db-jvm:
	$(DOCKER_GRADLE) --network styletemplate-net \
	  -e "STYLE_TEST_JDBC_URL=$(JDBC_URL)" \
	  $(GRADLE_IMAGE) gradle --no-daemon -q test

# Regenerate rules/ENFORCEMENT.md and ENFORCEMENT.zh-CN.md (how each rule is
# enforced, with its proofs) after changing rules.json, a lint config, a
# fixture or a contract helper.
enforcement:
	node tooling/scripts/enforcement.mjs

# Record what a change adds, and commit the locks with it: its migrations
# (BE-007) and, after running them, its tests (BE-026). Adds only: a test
# renamed, moved or merged is recorded with check-tests.mjs --update
# --replace=<old id> --by=<new id>, and one that goes with nothing in its
# place is a person's call (`style lock --accept-removals`).
lock:
	node tooling/scripts/check-migrations.mjs --update
	node tooling/scripts/check-tests.mjs --update

# The rules' self-test needs every stack's fixtures: it runs in the template,
# not in a project made from it (a project runs make check and make test-db).
template-only:
	@test "$(TEMPLATE)" = true || { \
	  echo "verify is the template's self-test;" \
	    "run it in the style-template repo."; \
	  exit 2; }
verify: template-only test-gate
	GOLANGCI_LINT=$(GOLANGCI_LINT) node tooling/scripts/verify.mjs
verify-fast: template-only
	GOLANGCI_LINT=$(GOLANGCI_LINT) node tooling/scripts/verify.mjs --skip-jvm

# One rule's text and why, instead of all of RULES.md: make rule ID=BE-016
rule:
	@node tooling/scripts/rules.mjs $(ID)

# Before a pull request: a brief for the REV-xxx review rules
# (rules/REVIEW.md), for a reviewer with a fresh context. BASE=<ref> overrides
# the base branch.
review:
	@node tooling/scripts/review.mjs $(if $(BASE),--base=$(BASE))

# What an agent runs: the same gates through tooling/scripts/gate.mjs, which
# bounds retries and stops with .gates/escalation.md (limits:
# rules/gate-policy.json).
gate-check:
	$(GATE) check
gate-verify:
	$(GATE) verify
gate-test-db:
	$(GATE) test-db
# The tooling's own tests: every tooling/scripts/*.test.mjs.
test-gate:
	node --test tooling/scripts/*.test.mjs

# In CI, on a pull request: lists the protected files it changes (CODEOWNERS
# then requires the rules owners' review).
check-protected:
	node tooling/scripts/check-protected.mjs $(if $(BASE),--base $(BASE))

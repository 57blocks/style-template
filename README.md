# style-template

[中文版](README.zh-CN.md)

Checkable rules for AI-written backend code. Add it to a project, and one command,
`style check`, holds the code to language style rules (`STY-xxx`) and backend rules
(`BE-xxx`): layering, raw SQL, outbound timeouts, safe Postgres migrations, API
contract coverage, N+1 query budgets and more. Every rule ships with fixtures that
prove it fires, so a rule that silently stops working fails the template's own CI.

- **Stacks:** Go (Gin), Python (FastAPI), TypeScript/Node (NestJS, Express, Fastify;
  pg, Kysely, Prisma and other ORMs), Java and Kotlin (Spring Boot), all on Postgres.
- **For agents:** a bounded-retry gate (`style gate`), a hook that keeps agents out
  of protected files, and a rules section in `AGENTS.md`.
- **Gradual adoption:** every rule starts at `error`. Init lists the rules an
  existing project fails in `levels.json`, at `error` with their counts; `style
  level` turns some down to `warn` or `off`, each with a reason and an optional
  expiry date: which ones is the project's call.
- **Out of the way:** everything lives in one `.style/` directory, with the template
  as a pinned dependency. Your code, build and linters are left as they are.

## Quick start

In the project root, with a tag of this repository (it is public: no
credentials needed):

```bash
npx github:57blocks/style-template#<tag> init --dry-run   # what it found and what it would write
npx github:57blocks/style-template#<tag> init
```

npx runs init from a temporary copy; nothing joins the project's own
dependencies. Init works on new and existing projects, whatever their package
manager. For an existing one it detects the stacks, source directories,
migrations and API spec, measures every rule, and writes `.style/` plus a
report, `.style/ADOPTION.md`. It pins `.style/package.json` to the same tag and
installs it there: from then on the project runs that copy (`style` runs only
from `.style/node_modules`).

Migrations are not locked at first: while a project is in development they may
still change. Before the first release, run `npm run style:lock -- --migrations`
once and commit `.style/locks/`; from then on a recorded migration never
changes (BE-007). A project already in production runs init with `--lock` instead,
which locks today's migrations as the baseline.

Init also adds these scripts to the project's `package.json`, when it has one.
They are the template's own: init and `style upgrade` replace a script of the
same name, and in a workspace each package that runs tests gets its own
`style:test`:

| Script | Runs |
|---|---|
| `npm run style:check` | `style check` |
| `npm run style:test` | The project's tests, run so they write the reports BE-026 reads; `test` stays as it is (TypeScript; `.style/ADOPTION.md`, step 7) |
| `npm run style:lock` | `style lock`: record a change's new migrations and tests; `-- --migrations`, `-- --accept-removals`, `-- --ci` pass its flags |
| `npm run style:install` | `npm --prefix .style ci`: after a fresh clone, and in CI |
| `npm run style -- <command>` | any `style` command, e.g. `npm run style -- tests` |

Without a `package.json` (Go, Python, JVM), call `.style/node_modules/.bin/style check`
directly, or from a Makefile target.

Commit `.style/`, including its `package-lock.json`. An empty directory gets one
stack's example code instead (`--stack=go|python|ts|jvm`).

## Commands

| Command | Does |
|---|---|
| `style check` | Every check below; fails if any fails |
| `style sg` | The ast-grep rules (cross-language backend rules) |
| `style sql` | squawk on migrations that are not locked yet |
| `style migrations` | The migration lock: recorded migrations must not change |
| `style api` | The API spec lint (x- extensions, contract tests asked for) |
| `style jobs` | Scheduled jobs and their entrypoints |
| `style lock` | Record what a change adds: its new migrations (BE-007) and the tests that ran (BE-026); commit the locks with it. `--migrations` starts locking migrations; `--accept-removals` takes out tests that no longer run (a person's call); `--ci` checks instead of writing |
| `style review [--base=<ref>]` | A brief for the review rules (REV-xxx, `rules/REVIEW.md`) to hand to a fresh-context reviewer before a pull request |
| `style tests` | BE-026: the tests that ran against the tests lock |
| `style gate <name>` | A gate with bounded retries, for agents |
| `style level [ids level]` | List rule levels, or set them: `style level BE-016 BE-024 warn --reason=… --for=90d`; `--baseline` regenerates it from today's findings |
| `style init [dir]` | Set a project up |
| `style upgrade [version]` | Move to the newest (or given) release and bring the project up to it |
| `style sync [--dry-run]` | Bring `.style/project.json` (stacks, sources, test reports, migrations, API specs) and the packages' style scripts up to the project's layout; the template stays |
| `style rules [<id> ...]` | One rule and why (`style rules BE-016`), so an agent reads that instead of all of RULES.md; no id: where the rule texts are |

`style` here is `.style/node_modules/.bin/style`, or `npm run style --` in a
project with the scripts. Findings are grouped by rule, each fix said once, with
a summary line; `--format=lines` (or `STYLE_FORMAT=lines`) prints one
`file:line: message` per finding instead, for tools and grep (`style gate` uses it).

## Configuration

| File in `.style/` | Holds |
|---|---|
| `project.json` | Where the code, API spec, migrations and handler layers are |
| `levels.json` | Rules turned down to `warn` or `off`, each with a reason and an optional `until`; change it with `style level` |
| `gate-policy.json` | Gates and their retry budgets |
| `protected.json` | Paths agents must not edit |
| `locks/` | One lock per migrations directory, and `tests.lock` (BE-026) |

## CI

```yaml
- run: npm run style:install
- run: npm run style:check
```

(Without the scripts: `npm --prefix .style ci`, then `.style/node_modules/.bin/style check`.)
Once the project locks its migrations, a change that adds one runs
`npm run style:lock` and commits the lock with it; the same command
records new tests after they run. CI fails while a lock is out
of date (docs/GUIDE.md, section 13).

## Upgrading

```bash
npm run style -- upgrade           # the newest release
npm run style -- upgrade 0.2.11    # or a given one
npm run style -- upgrade --dry-run # only say where it would move
```

It finds the newest `vX.Y.Z` tag (or registry version), points `.style/package.json`
at it, installs it, and runs the upgrade with the new version's code. Commit
`.style/` afterwards. Upgrade keeps the project's decisions: it adds new
migrations directories (locked if the project locks already) and new API
specs, raises rules that no longer have findings, and never changes a level a
person wrote.

## What it checks

- [RULES.md](rules/RULES.md): every rule and why.
- [ENFORCEMENT.md](rules/ENFORCEMENT.md): how each rule is checked, per stack (generated).
- [Support boundaries](rules/RULES.md#support-boundaries): what each stack,
  framework and library gets checked, and what it doesn't.
- [Usage guide](docs/GUIDE.md): everyday work, migrations and jobs, working with
  AI agents, changing the rules, adopting the template.

## Developing this repository

### Layout

```
rules/       What passing means: RULES.md (why), ENFORCEMENT.md (how, generated),
             rules.json (rule id → native lint rule),
             toolchain.json (the one version pin), gate-policy.json, protected.json,
             project.json (where this project's code, spec and migrations are),
             levels.json (rules turned down for now, with reason and expiry).
contracts/   The facts every stack must satisfy:
  api/         openapi.yaml; its x- extensions say which contract tests each operation needs.
  db/          Postgres migrations and their locked checksums.
  deploy/      jobs.yaml: scheduled jobs and their entrypoint per stack.
tooling/     How it is checked: scripts/ (cli, init, verify, gate, the lints, db.sh),
             ast-grep/ cross-language rules, sgconfig.yml.
stacks/      Reference implementations, one per stack, each usable on its own:
  go/ python/ ts/ jvm/   golden code, tests, and fixtures/ with deliberate violations.
docs/        The usage guide. Every Markdown document has a Chinese version, X.zh-CN.md.
AGENTS.md    What an agent must do.
```

`rules/` and `contracts/` say what must hold, `tooling/` checks it, and each
directory under `stacks/` shows one way to satisfy it. A new stack is a new
directory under `stacks/` plus its entry in the tooling's stack tables; nothing
above it changes. `node tooling/scripts/render-cronjobs.mjs <stack> --image <img>`
renders the jobs as Kubernetes CronJobs.

### Requirements

Node, Go, golangci-lint, `uv` and Docker. The
[usage guide](docs/GUIDE.md#requirements) says where each version is set.

```bash
npm install
make check         # lint golden code, as CI would
make test-db       # contract tests on a local Postgres (Docker)
make verify-fast   # self-test without the JVM (seconds)
make verify        # full self-test, JVM in Docker (minutes on the first run)
```

### Releasing

Bump `version` in `package.json`, commit, tag `v<version>`, and push the tag.
Projects move to it with `style upgrade`.

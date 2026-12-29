# style-template

[English](README.md)

面向 AI 编写的后端代码、可以自动检查的规则。把它加到项目里，一个命令 `style check` 就能让代码遵守语言风格规则（`STY-xxx`）和后端规则（`BE-xxx`）：分层、原始 SQL、外部调用超时、安全的 Postgres 迁移、API 契约覆盖、N+1 查询预算等。每条规则都带有证明它会生效的 fixture，如果某条规则悄悄失效，模板自己的 CI 就会失败。

- **技术栈：** Go（Gin）、Python（FastAPI）、TypeScript/Node（NestJS、Express、Fastify；pg、Kysely、Prisma 及其他 ORM）、Java 和 Kotlin（Spring Boot），数据库都是 Postgres。
- **面向 agent：** 有重试上限的 gate（`style gate`）、阻止 agent 修改受保护文件的 hook，以及 `AGENTS.md` 里的规则说明。
- **渐进接入：** 所有规则一开始都是 `error`。init 会把已有项目不通过的规则以 `error` 级别列进 `levels.json`，附问题数；用 `style level` 可以把其中一部分调成 `warn` 或 `off`，每条都附理由和可选的到期日：调低哪些由项目自己决定。
- **不打扰项目：** 所有内容都放在一个 `.style/` 目录里，模板作为固定版本的依赖。项目自己的代码、构建和 linter 保持原样。

## 快速开始

在项目根目录，指定本仓库的一个 tag（仓库是公开的，不需要凭据）：

```bash
npx github:57blocks/style-template#<tag> init --dry-run   # what it found and what it would write
npx github:57blocks/style-template#<tag> init
```

npx 从一份临时副本运行 init，项目自己的依赖里不会多出任何东西。init 对新项目和已有项目都适用，和项目用哪个包管理器无关。对已有项目，它会识别技术栈、源码目录、迁移和 API spec，测量每条规则，然后写入 `.style/` 和一份报告 `.style/ADOPTION.md`。它会把 `.style/package.json` 固定到同一个 tag 并装在 `.style/` 里，之后项目就运行这一份（`style` 只从 `.style/node_modules` 运行）。

迁移一开始不锁定：项目还在开发时，迁移仍然可以修改。第一次发布之前运行一次 `npm run style:lock -- --migrations` 并提交 `.style/locks/`；此后已记录的迁移永远不再修改（BE-007）。已经上线的项目运行 init 时改加 `--lock`，把现有的迁移锁定为基线。

如果项目有 `package.json`，init 还会往里加下面这些 script。它们归模板所有：init 和 `style upgrade` 会覆盖同名的 script；workspace 里每个有测试的包还会有自己的 `style:test`：

| Script | 运行 |
|---|---|
| `npm run style:check` | `style check` |
| `npm run style:test` | 运行项目的测试并输出 BE-026 要读的报告；原来的 `test` 不变（TypeScript；见 `.style/ADOPTION.md` 第 7 步） |
| `npm run style:lock` | `style lock`：记录改动新增的迁移和测试；`-- --migrations`、`-- --accept-removals`、`-- --ci` 传入它的参数 |
| `npm run style:install` | `npm --prefix .style ci`：新 clone 之后，以及在 CI 里 |
| `npm run style -- <command>` | 任意 `style` 命令，比如 `npm run style -- tests` |

没有 `package.json` 的项目（Go、Python、JVM）直接调用 `.style/node_modules/.bin/style check`，或者放进 Makefile 的 target 里。

提交 `.style/`，包括其中的 `package-lock.json`。如果是空目录，init 会改为放入一个技术栈的示例代码（`--stack=go|python|ts|jvm`）。

## 命令

| 命令 | 作用 |
|---|---|
| `style check` | 运行下面所有检查；任何一项失败就失败 |
| `style sg` | ast-grep 规则（跨语言的后端规则） |
| `style sql` | 用 squawk 检查还没锁定的迁移 |
| `style migrations` | 迁移锁：已记录的迁移不能再修改 |
| `style api` | API spec lint（x- 扩展、要求的契约测试） |
| `style jobs` | 定时任务及其入口 |
| `style lock` | 记录改动新增的东西：新迁移（BE-007）和跑过的测试（BE-026），锁随改动一起提交。`--migrations` 开始锁定迁移；`--accept-removals` 去掉不再运行的测试（人的决定）；`--ci` 只检查不写入 |
| `style review [--base=<ref>]` | 评审规则（REV-xxx，`rules/REVIEW.zh-CN.md`）的简报，开 PR 前交给一个上下文全新的评审者 |
| `style tests` | BE-026：用测试锁核对这次跑过的测试 |
| `style gate <name>` | 有重试上限的 gate，给 agent 用 |
| `style level [ids level]` | 查看或设置规则级别：`style level BE-016 BE-024 warn --reason=… --for=90d`；`--baseline` 按当前的检查结果重新生成 |
| `style init [dir]` | 接入项目 |
| `style upgrade [version]` | 升级到最新（或指定）的版本，并让项目跟上它 |
| `style sync [--dry-run]` | 把 `.style/project.json`（技术栈、源码目录、测试报告、迁移目录、API spec）和各包的 style script 更新到项目现在的结构，不动模板 |
| `style rules [<id> ...]` | 一条规则及其原因（`style rules BE-016`），agent 读这一条，而不是整份 RULES.md；不带编号时显示规则文档的位置 |

这里的 `style` 指 `.style/node_modules/.bin/style`；在有这些 script 的项目里也可以用 `npm run style --`。检查结果按规则分组，每条规则的修法只写一次，最后有一行汇总；加 `--format=lines`（或设置 `STYLE_FORMAT=lines`）则改为每个问题一行 `file:line: message`，方便工具解析和 grep（`style gate` 用的就是这种格式）。

## 配置

| `.style/` 里的文件 | 内容 |
|---|---|
| `project.json` | 代码、API spec、迁移和 handler 层在哪里 |
| `levels.json` | 调成 `warn` 或 `off` 的规则，每条附理由和可选的 `until`；用 `style level` 修改 |
| `gate-policy.json` | gate 及其重试次数上限 |
| `protected.json` | agent 不能修改的路径 |
| `locks/` | 每个迁移目录一个锁文件，以及 `tests.lock`（BE-026） |

## CI

```yaml
- run: npm run style:install
- run: npm run style:check
```

（没有这些 script 时：先 `npm --prefix .style ci`，再 `.style/node_modules/.bin/style check`。）项目开始锁定迁移之后，新增迁移的改动运行 `npm run style:lock`，把锁和迁移一起提交；新增的测试跑过之后，也用同一个命令记录。锁不是最新时 CI 会失败（docs/GUIDE.zh-CN.md 第 13 节）。

## 升级

```bash
npm run style -- upgrade           # the newest release
npm run style -- upgrade 0.2.10    # or a given one
npm run style -- upgrade --dry-run # only say where it would move
```

它会找到最新的 `vX.Y.Z` tag（或 registry 上的最新版本），把 `.style/package.json` 指向它并安装，然后用新版本的代码执行升级。完成后提交 `.style/`。升级会保留项目自己的决定：加入新出现的迁移目录（项目已经在锁定迁移时，同时锁定它们）和新出现的 API spec，把已经没有问题的规则调回 error，从不修改由人设置的级别。

## 检查什么

- [RULES.zh-CN.md](rules/RULES.zh-CN.md)：每条规则及其理由。
- [ENFORCEMENT.zh-CN.md](rules/ENFORCEMENT.zh-CN.md)：每条规则在各技术栈里怎么检查（自动生成）。
- [支持边界](rules/RULES.zh-CN.md#支持边界)：每个技术栈、框架和库检查什么、不检查什么。
- [使用指南](docs/GUIDE.zh-CN.md)：日常工作、迁移和定时任务、配合 AI agent 使用、修改规则、接入模板。

## 开发这个仓库

### 目录结构

```
rules/       什么算通过：RULES.md（为什么）、ENFORCEMENT.md（怎么落地，自动生成）、
             rules.json（规则编号 → 各语言原生 lint 规则）、
             toolchain.json（唯一的版本来源）、gate-policy.json、protected.json、
             project.json（本项目的代码、spec 和迁移在哪里）、
             levels.json（暂时调低的规则，附理由和到期日）。
contracts/   各技术栈都必须满足的事实来源：
  api/         openapi.yaml；其中的 x- 扩展说明每个操作需要哪些契约测试。
  db/          Postgres 迁移及其锁定的校验和。
  deploy/      jobs.yaml：定时任务及其在各技术栈中的入口。
tooling/     检查机制：scripts/（cli、init、verify、gate、各项检查、db.sh）、
             ast-grep/ 跨语言规则、sgconfig.yml。
stacks/      参考实现，每个技术栈一个目录，都可以单独拿走：
  go/ python/ ts/ jvm/   正确实现、测试，以及包含故意违规代码的 fixtures/。
docs/        使用指南。每个 Markdown 文档都有中文版 X.zh-CN.md。
AGENTS.md    agent 必须遵守的说明。
```

`rules/` 和 `contracts/` 规定要满足什么，`tooling/` 负责检查，`stacks/` 下的每个目录展示一种满足方式。新增一个技术栈，就是在 `stacks/` 下新建一个目录，再在 tooling 的技术栈配置表里加上它；上面几层都不用动。`node tooling/scripts/render-cronjobs.mjs <stack> --image <img>` 会把定时任务渲染成 Kubernetes CronJob。

### 依赖

Node、Go、golangci-lint、`uv` 和 Docker。每个工具的版本在哪里规定，见[使用指南](docs/GUIDE.zh-CN.md#依赖)。

```bash
npm install
make check         # lint golden code, as CI would
make test-db       # contract tests on a local Postgres (Docker)
make verify-fast   # self-test without the JVM (seconds)
make verify        # full self-test, JVM in Docker (minutes on the first run)
```

### 发布

修改 `package.json` 里的 `version`，提交，打 `v<version>` 的 tag 并推送这个 tag。项目运行 `style upgrade` 就能升级到新版本。

# 使用指南

[English](GUIDE.md)

本指南说明如何使用这个模板：搭建环境、在规则约束下写代码、新增 API 操作、迁移和定时任务、配合 AI agent 使用、修改规则，以及在自己的项目中采用它。README 是简要概览；`rules/RULES.md` 解释每条规则及其原因；`AGENTS.md` 是给 agent 读的简要说明。

## 目录

1. [模板是什么](#1-模板是什么)
2. [核心概念](#2-核心概念)
3. [目录结构](#3-目录结构)
4. [环境搭建](#4-环境搭建)
5. [日常工作](#5-日常工作)
6. [新增 API 操作](#6-新增-api-操作)
7. [新增迁移](#7-新增迁移)
8. [新增定时任务](#8-新增定时任务)
9. [配合 AI agent 使用](#9-配合-ai-agent-使用)
10. [修改规则](#10-修改规则)
11. [在项目中采用模板](#11-在项目中采用模板)
12. [新增技术栈](#12-新增技术栈)
13. [CI](#13-ci)
14. [常见问题](#14-常见问题)
15. [参考](#15-参考)

## 1. 模板是什么

这是一套后端规则，AI 写的代码（以及人写的代码）都必须遵守；同时附带在四个技术栈中强制执行这些规则的机制：Go/Gin、Python/FastAPI、TypeScript/NestJS、Java/Kotlin/Spring Boot，数据库均为 Postgres。Node 规则还覆盖 Express、Fastify 以及常用的 ORM 和 HTTP 客户端；每一项检查什么、不检查什么，见 [RULES.zh-CN.md 的"支持边界"](../rules/RULES.zh-CN.md#支持边界)。

规则分两类：

- **风格规则**（`STY-001` 到 `STY-011`）：格式、import、命名、抑制注释、错误处理、日志、配置读取、复杂度、类型、TODO、类型检查层面的正确性。
- **后端规则**（`BE-001` 到 `BE-025`）：分层、SQL 安全、超时、密钥、错误信息暴露、迁移、N+1、幂等、分页、授权、行级范围、树结构完整性、并发、字面搜索。

重点不在于规则清单本身，而在于**每条规则都由机器检查，而且检查本身也经过测试**。只写在文档里的规则只是建议，agent 在压力下不会遵守。

## 2. 核心概念

**规则编号。** 每条检查结果都带规则编号（如 `BE-016: …`），到 `rules/RULES.zh-CN.md` 里查原因和修法。

**规则的三种执行方式。**

| 方式 | 怎么检查 | 例子 |
|---|---|---|
| 静态检查 | 各语言原生 linter（golangci-lint、Ruff、ESLint、Checkstyle、PMD、detekt）、自定义 ast-grep 规则、检查 SQL 的 squawk | STY-001..010、BE-001..007 |
| 规范检查 | `tooling/scripts/check-api-tests.mjs` 读取 `contracts/api/openapi.yaml`，要求每个技术栈都为每个操作写好对应的契约测试 | BE-008..025（测试是否存在） |
| 运行时契约测试 | 共享的 helper 对真实 Postgres 发真实请求，失败时报出规则编号 | BE-008..025（代码行为是否正确） |

规范检查和运行时 helper 配合工作：spec 里的 `x-` 扩展声明一个操作承诺了什么（它是列表、它是幂等的、它按行过滤……）；lint 确保有测试覆盖这个承诺；helper 确保承诺确实成立。

**正确实现与反面用例。** 每个技术栈都有一份必须通过所有检查的*正确实现*（`internal/`、`app/`、`src/`），以及必须失败的*反面用例*：

- `fixtures/violations/`：故意违反风格或后端规则的代码，每处违规在上一行标注 `// expect: STY-xxx`。
- `fixtures/unformatted/`：格式化工具必须报错的代码。
- `fixtures/runtime/`：故意写错的实现，每个都必须让对应的契约测试以预期的规则编号失败。

反面用例里的某一行也可以标注 `// expect-clean: 编号`，表示这是一段曾被规则误报的正确代码，规则在这里必须保持沉默。这样修好的误报就不会再回来。

**自测。** `make verify` 证明每条规则都能在它的反面用例上触发，并且正确实现是干净的。如果升级 linter、改配置或改 helper 导致某条规则抓不到它的违规，verify 就会失败。只要规则、linter 或 helper 有改动，就要跑一遍。

**Gate。** agent 通过 `tooling/scripts/gate.mjs` 运行检查。它会限制重试次数，并决定什么时候停下来交给人处理（见第 9 节）。

**受保护文件。** `rules/protected.json` 列出了定义"什么算通过"的文件：规则、lint 配置、反面用例、测试 helper、tooling。Claude Code 的钩子会拒绝 agent 修改它们；在 pull request 里，CODEOWNERS 要求规则负责人审核。

## 3. 目录结构

```
rules/       什么算通过
  RULES.md         每条规则、原因，以及修改规则时要检查的事项（中文版 RULES.zh-CN.md）
  ENFORCEMENT.md   每条规则在每种语言里由什么执行，以及证明它有效的用例
                   （由 `make enforcement` 生成，verify 检查是否最新）
  rules.json       规则编号 → 各语言原生 lint 规则（verify 读取）
  toolchain.json   所有工具的唯一版本来源
  gate-policy.json gate 的重试上限和环境问题判定模式
  protected.json   agent 不得修改的文件
contracts/   各技术栈都必须满足的事实来源
  api/openapi.yaml API；x- 扩展说明每个操作需要哪些测试
  db/migrations/   Postgres 迁移，以及 migrations.lock（校验和）
  deploy/jobs.yaml 定时任务及其在各技术栈中的入口
tooling/     检查机制
  scripts/         verify、gate、规范检查、db.sh、render-cronjobs、protect-hook
  ast-grep/        跨语言的自定义规则；sgconfig.yml
stacks/      参考实现，每个技术栈一个目录
  go/ python/ ts/ jvm/
docs/        本指南
AGENTS.md    给 agent 的简要说明
```

`rules/` 和 `contracts/` 规定要满足什么，`tooling/` 负责检查，`stacks/` 下的每个目录展示一种满足方式。先改契约，再改各技术栈。

各技术栈内部：

| 技术栈 | 正确实现 | 测试与契约 helper | 反面用例 |
|---|---|---|---|
| Go（Gin） | `internal/{http,service,repository}` | `internal/**/_test.go`，helper 在 `internal/repository/ordertest` | `fixtures/` |
| Python（FastAPI） | `app/{api,services,repositories}` | `tests/`，helper 在 `tests/contract.py` | `fixtures/` |
| TypeScript（NestJS） | `src/` | `test/`，helper 在 `test/contract.ts` | `fixtures/` |
| Java/Kotlin（Spring Boot） | `src/main/java/com/example/` | `src/test/java/`，helper 在 `OrderContract.java` | `fixtures/` |

## 4. 环境搭建

### 依赖

有五个工具需要本机提供，每个的版本只在一处规定：

| 工具 | 版本 | 用途 |
|---|---|---|
| Node | 22 或更高 | tooling、TypeScript 技术栈 |
| Go | `stacks/go/go.mod` | Go 技术栈 |
| golangci-lint | `rules/toolchain.json` | Go 的 lint |
| `uv` | 任意 | Ruff 和 Python 测试，版本由 Makefile 和 `uv.lock` 固定 |
| Docker | 任意 | 契约测试用的 Postgres；JVM 技术栈用的 Gradle，镜像见 `rules/toolchain.json` |

其他工具（ast-grep、squawk、ESLint、Ruff、Checkstyle 等）的版本都固定在 `rules/toolchain.json` 里，由 `npm install`、`uv` 或 Gradle 镜像安装。这五个工具用什么方式安装都可以（mise、asdf、Homebrew……），模板不依赖任何版本管理器。golangci-lint 或 ast-grep 不是固定版本时，`make verify` 会拒绝运行。如果 `PATH` 里排在前面的 golangci-lint 版本不对，可以给 Makefile 指定正确的那个：

```bash
make check GOLANGCI_LINT=/path/to/golangci-lint
```

### 第一次运行

```bash
npm install          # ast-grep、squawk 以及 TypeScript 技术栈的依赖
make check           # 对正确实现做静态检查
make test-db         # 在本地 Docker 里的 Postgres 上跑契约测试
make verify          # 自测：每条规则都能触发，正确实现是干净的
make db-down         # 删除测试数据库
```

`make test-db` 会在 55432 端口启动一个只用于测试的 Postgres，并应用 `contracts/db/migrations`。JVM 部分在 `gradle:8.14-jdk21` 镜像中运行 Gradle，并使用一个具名的缓存卷，所以第一次运行要下载依赖，会比较慢。

`make verify-fast` 是不含 JVM 的 verify，适合本地快速迭代。

## 5. 日常工作

所有技术栈用同一组命令：

| 命令 | 作用 |
|---|---|
| `make fmt` | 把代码格式化成统一风格（四个技术栈） |
| `make check` | CI 跑的内容：格式、lint、自定义规则、迁移、规范检查、定时任务 |
| `make test-db` | 在 Postgres 上跑正确实现的测试，包括契约测试 |
| `make verify` | 规则自测（规则或 tooling 有改动时需要跑） |

典型流程：

1. 写代码时照着本技术栈的正确实现改，不要凭记忆写（`AGENTS.md` 列出了该从哪些文件开始）。
2. `make fmt`。
3. `make check`，逐条修复。每条信息都写明了规则和修法。
4. 如果改动涉及数据访问或 API 操作，跑 `make test-db`。

**看懂检查结果。** 关键是规则编号：

```
stacks/go/internal/service/x.go:42: STY-008 cognitive complexity 12 (> 10)
contracts/api/openapi.yaml:104: BE-016: listRegions sorts by sort with no AssertSortedPaging(…) test in go/internal.
BE-020: listRegions with parent=eu as a caller covering [eu-west] returned 200 [eu-central eu-west], want 200 [eu-west]
```

第一条来自 linter，第二条来自规范检查，第三条来自运行时契约测试。到 `rules/RULES.zh-CN.md` 里查对应编号。

**抑制检查结果。** 尽量避免。确实需要时，抑制注释必须写明规则并给出理由（STY-004）。例如 Go：`//nolint:wrapcheck // STY-004: the repository already says which region.`。不带说明的 `//nolint`、`# noqa` 或 `@SuppressWarnings` 本身就会被报出来。

测试可以放在 `test/`、`tests/` 目录，也可以写成和代码放在一起的 `*.test.ts`、`*-test.ts` 或 `*.spec.ts`；测试规则会作用于这些文件（允许打印输出、`!`、复杂的用例表）。环境变量要在配置模块里读取，配置模块可以命名为 `config.*`、`*.config.*`、`env.*` 或 `*-env.*`；确实没法这样做的地方（比如装饰器参数），在上方写一行 `// STY-007: <理由>`。不要用 `NODE_ENV === "test"` 来判断是否在测试，启动入口里也不行：从 `app.ts` 导出 `createApp({ logger, databaseUrl })`，让 `main.ts` 只做"读配置、创建应用、开始监听"这三件事，测试自己创建应用。

不支持绑定参数的 SQL，比如 DDL（`CREATE SUBSCRIPTION … CONNECTION '…'`），或迁移里由常量生成的列定义，要在语句正上方写一行 `// BE-002: <为什么这段文本是安全的>`。理由为空时仍会被报出来。

## 6. 新增 API 操作

先写 spec，lint 会告诉你需要写哪些测试。

1. **在 `contracts/api/openapi.yaml` 中描述操作**，并用 `x-` 扩展写明它的承诺（完整列表见 [15.2](#152-spec-扩展)）。例如一个分页、检查角色、按行过滤的列表：

   ```yaml
   /admin/things:
     get:
       operationId: listThings
       x-roles: [thing-admin]
       x-list: true
       x-row-scope: { attribute: region, hierarchy: regions }
       parameters:
         - { name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 100, default: 20 } }
         - { name: after, in: query, schema: { type: string, maxLength: 200 } }
   ```

2. **运行 `make check-api`。** 它会按技术栈列出这个操作现在需要的所有测试，例如 `BE-008: listThings is a list operation with no AssertQueryBudget(…"listThings"…) test in go/internal`。

3. **在每个技术栈中实现这个操作**，照着正确实现写：handler/controller → service → repository，SQL 只出现在 repository 里，角色在路由上声明。

4. **写 lint 要求的测试**：调用共享 helper，并传入 operationId，真正的检查由 helper 完成。例如 Go：

   ```go
   ordertest.AssertPageBounds(t, "listThings", service.MaxPageSize, service.DefaultPageSize, seed, get)
   ```

5. **运行 `make check-api` 和 `make test-db`**，直到两者都通过。

**由代码生成的 spec。** 如果框架会生成 OpenAPI 文档（`@nestjs/swagger`、springdoc），就在检查前把它导出成文件，再让 lint 检查它：`make check-api SPEC=build/openapi.json`。JSON 和 YAML 都可以。操作级的扩展在代码里声明（Nest：`@ApiExtension('x-list', true)`）。如果生成器没法给参数加扩展（`x-filter`、`x-sort`），就在导出脚本里补上。路由覆盖和角色覆盖测试也要指向同一个文件。

路由覆盖和角色覆盖不需要逐个操作写测试。每个技术栈都有一个测试，会对照 spec 检查所有实际提供的路由（BE-017、BE-019）。新路由如果没写进 spec 或没声明角色，会在那里失败。

## 7. 新增迁移

1. 新建 `contracts/db/migrations/V<n>__<内容>.sql`。永远不要修改或删除已锁定的迁移（BE-007）；还没锁定的迁移可以修改。
2. 写不会长时间锁表的 DDL（BE-006），由 squawk 检查。常见写法：
   - 文件开头设置 `lock_timeout` 和 `statement_timeout`。
   - 建索引用 `CREATE INDEX CONCURRENTLY IF NOT EXISTS`。
   - 加外键或检查约束分两步：一个迁移里加 `NOT VALID`，下一个迁移里 `VALIDATE`。
   - 让迁移可以重复执行（`IF NOT EXISTS` 或 `DO` 块）。
3. `make check-db`。
4. 项目开始锁定之后（见下文），在这次改动的最后一步运行 `style lock`（`make lock`），把锁和迁移一起提交；有迁移没被记录时 CI 会失败（`style lock --ci`）。此后任何对它的修改都会被报为 BE-007。要改本分支已经锁过的迁移，先从锁里删掉它那一行，再重新锁。

### 什么时候开始锁定

锁定决定了一个迁移是否算作历史：BE-007 只禁止修改锁文件里记录过的迁移。AGENTS.md 也是这样告诉 agent 的。

- **开发阶段**（还没发布，数据库可以重建）：不锁定。`init` 默认不锁定，除非加 `--lock`，所以迁移仍然可以改写、合并或重新编号。squawk 会检查所有迁移（BE-006）。
- **第一次发布之前**：整理迁移（可以压缩合并），运行一次 `style lock --migrations` 并提交 `.style/locks/`。此后 CI 会检查锁（第 13 节）。此后已记录的迁移永远不再修改，有问题就新建迁移来修正。
- **已经上线的现有项目**：运行 `init --lock`，把现有的迁移锁定为基线。
- **解锁**：`.style/locks/` 受保护，agent 改不了。由人删除 `.style/locks/<目录>.lock`（或其中要放开的条目）并提交；之后 `style lock --migrations` 会重新记录。只有在开发环境以外的数据库还没执行过这些迁移时才这样做。

`tooling/scripts/db.sh` 按版本号顺序（`sort -V`）应用迁移。其他执行迁移的工具也必须这样，否则 `V10` 会排在 `V2` 前面执行。

**用代码写的迁移。** 用查询构建器写的迁移（比如 TypeScript 的 Kysely）适用同样的规则：

- 校验和锁（BE-007）覆盖所有按迁移方式命名的文件（`V3__x.sql`、`0012_x.ts`、`.js`、`.py`），把 `check-migrations.mjs` 指向那个目录即可。列出所有迁移的 `index.ts` 不会被锁定。
- Prisma 的每个迁移是一个目录（`20260730093000_name/migration.sql`），校验和锁同样覆盖它们。Prisma 生成的 `CREATE INDEX` 不带 CONCURRENTLY：用 `--create-only` 生成迁移后手动修改 SQL。
- ast-grep 会按 BE-006 检查 `**/migrations/**` 下的文件，报出以下几种情况：对不是本迁移创建的表调用 `createIndex`、`up` 里没有设置 `lock_timeout`、`addForeignKeyConstraint`、`setNotNull()`、`setDataType()`。这些步骤要用 `sql` 按上面的安全写法来写。

## 8. 新增定时任务

1. 在 `contracts/deploy/jobs.yaml` 中声明任务：执行计划、`lockId`，以及每个技术栈的单次运行入口（`file`、`run`、`dir`）。
2. 在每个技术栈中实现入口：通过该技术栈的单实例运行 helper（`internal/platform/singleflight`、`app/platform/single_flight.py`、`src/platform/single-flight.ts`、`com.example.platform.SingleFlight`）来做工作。helper 在一个固定的连接上获取 advisory lock，锁被占用时跳过本次运行，并且即使出错也在同一个连接上释放锁（BE-015）。
3. 用 `assertSingleFlight` helper 测试。
4. 入口最后输出一行 `<name> done`。`make check-jobs` 检查声明；`make verify` 会把每个入口实际运行一次，并检查有没有这一行。
5. 生成 Kubernetes CronJob：

   ```bash
   node tooling/scripts/render-cronjobs.mjs go --image registry.example.com/app:1.2.3
   ```

## 9. 配合 AI agent 使用

**简要说明。** `AGENTS.md` 是写给 agent 的。Codex 等会读取 `AGENTS.md` 的 agent 会自动加载它；项目里没有 `CLAUDE.md` 时，Claude Code 也会。有 `CLAUDE.md`（或 `.claude/CLAUDE.md`）的项目，Claude Code 只读那个文件；Gemini CLI 读的是 `GEMINI.md`。这两种文件都需要一行 `@AGENTS.md` 来导入简要说明（Markdown 链接不算导入）。项目里已有的这类文件，init 会加上这一行。简要说明要保持简短：它只指向规则，不重复规则内容。

**用 gate 代替直接跑命令。** agent 通过 gate 运行检查：

```bash
make gate-check      # 通过 gate 运行 make check
make gate-test-db    # 通过 gate 运行 make test-db
make gate-verify     # 通过 gate 运行 make verify
```

每次运行有四种结果：

| 结果 | 含义 | agent 该做什么 |
|---|---|---|
| `PASS`（退出码 0） | 通过，失败计数清零 | 继续 |
| `FAIL`（退出码 1） | 代码问题 | 按检查结果修复后重试 |
| `INFRA`（退出码 3） | 环境问题（Docker、数据库、网络、工具版本不对） | 修环境，不要为此改代码 |
| `STOP`（退出码 4） | 重试次数用完、同样的错误原样重复出现，或环境问题持续 | 停下来，把 `.gates/escalation.md` 交给人 |

上限写在 `rules/gate-policy.json`：连续 5 次代码失败、连续 2 次完全相同的失败、2 次环境失败。只有上次运行之后改过文件，失败才计数：工作区没变时再跑一遍 gate（比如为了重新看输出），得到的是同样的失败，不占用次数。工具版本不对被刻意归为环境问题：如果让 agent 在代码里修，它往往会把项目（go.mod、版本固定）降级去迁就工具。

**解除已停止的 gate 由人来做。** 看过 escalation 之后：

```bash
node tooling/scripts/gate.mjs check --reset
```

**让规则保持在视野里。** 长会话会被压缩，摘要可能丢掉某条指令；subagent 启动时则完全没有会话的指令。所以 `.claude/settings.json`（项目里由 init 写入）还会运行 `tooling/scripts/agents-hook.mjs`：上下文压缩之后（`SessionStart`，matcher 为 `compact`），它把 AGENTS.md 里 style-template 的那一段再输出一次；每个 subagent 启动时（`SubagentStart`），它把同样的文字作为上下文加进去。verify 让 AGENTS.md 保持在 9,800 字符以内、这一段在 2,000 字符以内，所以 hook 的输出不会被截断。其他 agent 照常读取 AGENTS.md。

**开 PR 前的评审。** 工具查不出来的东西在 `rules/REVIEW.zh-CN.md`（REV-xxx）里：命名、复用、注释、硬编码的值、测试质量。gate 通过之后，`make review`（项目里是 `style review`）输出一份简报，包含这些规则、涉及的文件和 diff。agent 把它交给一个没写这段代码的评审者，也就是一个上下文全新的 subagent：`.claude/skills/` 里的 `style-review` skill 为 Claude Code 做这件事，init 会把它装进项目。其他 agent 可以运行同一个命令，用同样的方式把简报交出去。评审不是强制的；它在 PR 之前抓住评审者本来会提出的问题。

**保护机制。** `.claude/settings.json` 安装了一个 PreToolUse 钩子（`tooling/scripts/protect-hook.mjs`），阻止 agent 修改受保护文件。有意修改规则的人在当次会话中设置 `STYLE_RULE_CHANGE=1`。在 pull request 中，CODEOWNERS（由 `rules/protected.json` 生成）要求规则负责人审核。请把占位符 `@your-org/backend-rules` 换成你们的团队。

## 10. 修改规则

修改规则是有意为之、需要审核的变更。每条新规则都要具备和现有规则一样的组成部分，并由 `make verify` 证明。

### 新增静态规则

1. 在 `rules/rules.json` 中添加规则：标题，以及各语言对应的原生 lint 规则（如 `"go": ["gocognit"]`），或 `"runtime"`。
2. 在该技术栈的 lint 配置里启用这条规则，或在 `tooling/ast-grep/rules/<编号>-<语言>.yml` 写一条 ast-grep 规则。
3. 在每个技术栈的 `fixtures/violations/` 中加一处违规，并在上一行标注 `// expect: <编号>`（或 `#`、`--`）。如果是因为规则误报了正确代码而要收窄规则，就把那段正确代码也加进去，标注 `// expect-clean: <编号>`。
4. 在 `rules/RULES.md` 和 `rules/RULES.zh-CN.md` 中解释这条规则；如果 agent 需要知道，也写进 `AGENTS.md`（它只有英文版）。然后运行 `make enforcement` 重新生成 `rules/ENFORCEMENT.md` 和中文版。verify 会检查除 `AGENTS.md` 以外的每个文档都有中英文两版。
5. `make verify`：规则必须在每个 `expect` 用例上触发，而在 `expect-clean` 用例和正确实现上都不报。如果某条 TypeScript lint 规则被开启却没在 `rules.json` 里对应规则编号，verify 也会失败。

### 新增运行时规则

1. 在 `rules/rules.json` 中添加规则，各技术栈写 `"runtime"`，规范检查写 `"api-tests:<编号>"`。
2. 如果操作要通过 spec 声明是否适用，就新增对应的 `x-` 扩展，并在 `tooling/scripts/check-api-tests.mjs` 里写明它要求哪个 helper（在 `STACKS` 表中为每个技术栈写一个 helper 名）。在 `contracts/api/fixtures/openapi.yaml` 中加一个没写测试的操作，标注 `# expect: <编号>`。
3. 在每个技术栈的契约文件里写 helper。每条断言信息都以规则编号开头。最重要的检查放在最前面：pytest、`node:test` 和 JUnit 遇到第一个失败就会停止。
4. 在正确实现的测试中调用 helper。
5. 在每个技术栈的 `fixtures/runtime/` 中加一个错误实现。它应该是你预计 agent 会犯的错，并且只错一处。
6. 把编号加进 `tooling/scripts/verify.mjs` 的 `RUNTIME_IDS`；如果正确实现的测试数量增加了，同时调高 `GOLDEN_MIN_TESTS`。
7. `make verify`，跑两遍。并发测试可能碰巧通过：在反面用例里人为放大竞争窗口（在检查和写入之间停顿），同时保留一个停顿相同、但实现正确的对照变体，它必须通过。

`rules/RULES.zh-CN.md`"修改规则"一节下的清单涵盖了反面用例和测试 helper。写新 helper 前先读一遍。

## 11. 在项目中采用模板

一个命令完成接入：在模板的检出目录里运行 `init.mjs`，指向项目目录。它写入的所有内容都放在一个目录 `.style/` 里；模板的代码不复制，而是作为依赖：

```
.style/
  package.json       依赖固定版本的 style-template
  project.json       本项目的代码、spec 和迁移在哪里
  levels.json        暂时调低的规则，附理由和到期日
  gate-policy.json   protected.json
  locks/             每个迁移目录一个锁文件（BE-007），按目录路径存放
  ADOPTION.md        项目现状和需要人来完成的事（只有英文版；每次升级都会重写）
  node_modules/      安装好的模板（被 gitignore 忽略）
```

在 `.style/` 之外，它只在 AGENTS.md 里追加规则一节（放在标记之间），并把保护 hook 加进 `.claude/settings.json`，这两处都是 agent 会读取的位置。项目里已有的 `CLAUDE.md`、`.claude/CLAUDE.md` 或 `GEMINI.md`，会得到一行导入 AGENTS.md 的内容（放在标记之间；已经导入过的不动）；这些文件 init 一个都不会新建。它从不往项目自己的目录里写文件，从不覆盖已有文件，已经接入过的项目会拒绝再次运行；`--dry-run` 只列出会写哪些文件。

`--source` 指定 `.style/package.json` 从哪里获取模板：带 tag 的 git URL（`github:<org>/style-template#v0.2.10`）、registry 上的版本，或者一个 tarball。不传时，init 沿用它自己被运行时的地址：`npx github:<org>/style-template#v0.2.10 init` 会让 `.style/` 固定到同一个地址，项目自己的依赖里不会多出任何东西。（如果先把模板装进了项目，init 会固定到 package.json 里的那个地址，报告会提示删掉这个根依赖：`style` 只从 `.style/node_modules` 运行，会拒绝任何其他副本。）两者都没有时，默认值是当前这个检出目录（`file:`），只在这台机器上有效。init 会自己装好模板；提交 `.style/` 时要带上其中的 `package-lock.json`，CI 里以及新 clone 之后运行 `npm --prefix .style ci`（升级版本时用 `install`，它会更新 lock）。有 `package.json` 的项目还会得到 `style`、`style:check`、`style:lock` 和 `style:install`，TypeScript 测试还会有 `style:test`：运行测试并输出报告（项目自己的 `test` 不变）。这些 script 归模板所有，init 和 upgrade 会覆盖同名的，所以可以简写成 `npm run style:check`。之后项目运行安装好的模板：

| 命令 | 作用 |
|---|---|
| `.style/node_modules/.bin/style check` | 全部检查：ast-grep 规则、对未锁定迁移运行 squawk、迁移锁、spec lint、定时任务检查 |
| `style gate check` | 同上，通过 gate 运行，供 agent 使用 |
| `style lock` | 记录改动新增的东西：新迁移（`--migrations` 开始锁定迁移）和跑过的测试；`--replace=<旧 id> --by=<新 id>` 记录改名、移动或合并成新测试的测试；`--accept-removals` 去掉不再运行的测试（人的决定）；`--ci` 只检查 |
| `style upgrade [version]` | 升级到最新（或指定）的版本（见下文） |
| `style sync [--dry-run]` | 把 `.style/project.json` 和 style script 更新到项目现在的结构，不动模板（见下文） |
| `style rules [<id> ...]` | 一条规则及其原因；不带编号时显示 RULES.md 和 REVIEW.md 在哪里 |

`.style/protected.json` 保护的是决定“什么算通过”的文件：`.style/*.json`、`.style/.gitignore` 和 `.style/locks/**`。ADOPTION.md 和 UPGRADE.md 只是说明，不受保护。要让这些路径的改动必须经过规则负责人审核，把它们加进 CODEOWNERS（`/.style/*.json`、`/.style/.gitignore`、`/.style/locks/`，各自配上 `@your-org/backend-rules`）。只有在 branch protection 或 ruleset 要求 code owner 审核时，CODEOWNERS 才会阻止合并；GitHub 免费套餐下的私有仓库两者都开不了，这时唯一的防线就是保护 hook。

### 新项目

```bash
node <style-template>/tooling/scripts/init.mjs my-service --stack=ts --source=<spec>
```

空目录（或者只有 `.git`、README、LICENSE 的目录）会得到：`stacks/` 下一个技术栈的示例代码、示例 `contracts/`、一个包含该技术栈 `fmt`、`check` 和 `test-db` 目标的 Makefile（会调用 `style check`）、AGENTS.md 和 hook。所有规则都是 error。然后：

1. 完成该技术栈的安装步骤（TS 是 `npm install`），再运行 `make check`：示例代码能通过。
2. 把示例领域换成你们的：spec 从第一个接口起就带上 `x-` 扩展，迁移从 V1 开始，契约 helper 的数据准备改成你们的领域。
3. 在 CI 里运行 `make check` 和 `make test-db`。

`make verify` 留在模板里：它需要所有技术栈的反面用例。

### 已有项目

```bash
node <style-template>/tooling/scripts/init.mjs path/to/project --source=<spec>
```

项目保留自己的代码、构建和 linter。init 会：

1. 探测技术栈及其源码目录（monorepo 里每个包都算，测试工程不算）、所有迁移目录（包括 `migrations/<数据库>/`）和所有 OpenAPI spec（每个 spec 是 `apis` 中的一项），写进 `.style/project.json`。技术栈靠这些文件识别：go.mod、pyproject.toml（或 Python 代码旁边的 setup.py / requirements.txt）、tsconfig.json、build.gradle(.kts) 或 pom.xml；纯 JavaScript 不在覆盖范围内。迁移靠文件名识别：`V1__x.sql`、`0001_x.sql`（`.ts`、`.js`、`.py`），要在带 `migration(s)` 的路径下或 Drizzle 的 journal 旁边；`<version>_x/migration.sql`（Prisma）；`0001_x.up.sql`（golang-migrate）；Alembic 的 revision。测试路径（`test/`、`tests/`、`__tests__/`、`e2e/`、`fixtures/`、`testdata/`）下的 SQL 是给测试准备数据用的，不算迁移。猜错了或者漏了就改这个文件。
2. 不锁定迁移，开发中的项目仍然可以改写它们；第一次发布之前运行 `style lock --migrations`（见第 7 节"什么时候开始锁定"）。已经上线的项目加 `--lock`，把现有的全部迁移锁定为基线。今天之前的修改它无从得知；此后，已锁定迁移里的问题不再报告，因为它们无法修复。
3. 测量，所有规则都保持 error：调低哪些规则、为什么调低，由项目自己决定。`.style/levels.json` 以 error 级别列出每条不通过的规则，附问题数，不带日期；报告给出调低它们的命令 `style level <ids> warn --reason=… --for=90d`（天数由 `--grace-days` 设置）。之后可以用 `style level --baseline` 按检查结果重新生成这份列表。
4. 生成 `.style/ADOPTION.md`（只有英文版）：发现了什么、哪些规则有问题，以及需要人来完成的事：spec 的 `x-` 扩展、有了契约测试之后在 `project.json` 里设置每个 API 的 `tests`、对照 linter 配置、接入 CI。如果项目的 `.gitignore` 忽略了 `.claude/settings.json`，它也会指出来，因为这样 hook 只在一台机器上生效；如果没有任何文件匹配 BE-001 和 BE-005 的 handler glob，它也会提示：请在 `project.json` 的 `layers.handlers` 里列出你们的 handler（见 RULES.zh-CN.md 的"Node 库"一节）。没有 spec 文件时，它会按每个服务的框架说明怎么导出：如果 Nest 的 `SwaggerModule` 已经在生成 spec，就指出是哪个文件、哪个路由返回 JSON；否则说明怎么加上（NestJS、Fastify、Express、FastAPI、Gin、Spring Boot）。提交每个 spec，它的路由变化时重新生成；由代码生成的 spec 要在 CI 里检查它和代码一致（见第 13 节）。针对 BE-026，它还会说明每个技术栈的测试怎么输出报告。TypeScript 的报告放在一个目录 `.style/.gates/reports/ts/` 里，每个包一个文件：monorepo 里的包各自运行测试，测试框架也常常不同。它会列出每个有 test script 的包、它的测试框架（Vitest、Jest、Mocha、`node --test`、`bun test`），以及 init 为它加的 `style:test` 脚本（见第 13 节）；测试是普通脚本的，会提示迁移到 `node:test`。


在信任"检查通过"之前，先读一下 [RULES.zh-CN.md 的"支持边界"](../rules/RULES.zh-CN.md#支持边界)：不适用于你们框架或数据库的规则，什么都不会报。

之后修复这些问题，或者用 `style level` 调低规则（需要写理由，并经过审核）；用 `style level <id> error` 把规则调回 error。

### 项目结构变化之后

init 只写一次 `.style/project.json`。之后新增或移除了服务、包、技术栈、迁移目录或 API spec，运行 `.style/node_modules/.bin/style sync`（或 `npm run style -- sync`）。它按 init 的方式重新探测项目，把 `project.json` 更新到现状；同时让各个 `package.json` 里的 style script 保持最新：新出现且有测试的包会得到自己的 `style:test`，和 init 给的一样。其他都不动：已安装的模板、规则级别、AGENTS.md 和报告保持原样。`--dry-run` 只打印会改什么。

| 字段 | 加入 | 移除 |
|---|---|---|
| `sources` | 新出现的源码目录 | 已经不存在的目录 |
| `stacks` | 有了第一个源码目录的技术栈 | 没有任何源码目录的技术栈 |
| `testReports` | 新技术栈的默认路径；新 JVM 模块的报告目录 | 被移除的技术栈的路径；被移除的 JVM 模块的报告目录 |
| `migrations` | 新出现的目录（项目已在锁定迁移时，作为基线锁定） | 已经不存在且没有锁文件的目录 |
| `apis` | 新出现的 spec，`tests` 为空 | 从不移除 |

仍然存在的条目保持项目里的写法；探测到的目录如果在某个已列目录之内，或者包含它，就不会加进来，所以人为收窄过的 `sources` 不会被放宽。已经不存在但有锁文件的迁移目录、已经不存在的 API spec 会保留并报告出来：移除它们会让某项检查停掉，这由人决定。`apis[].tests`、`jobs` 和 `layers` 不是探测出来的，sync 不会动。新的源码目录可能带来新的问题：之后运行 `style check`，并提交 sync 写过的文件（`project.json`、改到的 `package.json`，锁定了新目录时连同 `.style/locks/`）。

### 升级到新版模板

运行 `.style/node_modules/.bin/style upgrade`（或 `npm run style -- upgrade`）。它会找到最新的版本，即 git 依赖里最高的 `vX.Y.Z` tag，或者 registry 上的最新版本；把 `.style/package.json` 指向它，用 `npm --prefix .style install` 安装（同时更新 lock），然后用新版本的代码执行升级。`style upgrade 1.2.0` 升级到指定版本，`--dry-run` 只显示会升级到哪个版本，`--no-bump` 则用已经安装的版本执行升级（适用于手动改过依赖的情况）。它会保留项目自己的决定：

- 做 `style sync` 做的事（见上文）：`project.json` 跟上项目的技术栈、源码目录、测试报告、迁移目录和 API spec。UPGRADE.md 会列出加了什么、移除了什么。
- 如果项目已经在锁定迁移（`.style/locks/` 里有锁文件），也会锁定新增的迁移目录；已有的锁文件不动。测试路径下的目录不会加进来。旧版 init 已经列进去的会保留（这是项目自己的决定）：UPGRADE.md 会点名，由人从 `migrations` 里删掉它，并删除 `.style/locks/` 下对应的锁文件。
- 之后新增的 API spec 会加进 `apis`，`tests` 为空（`"tests": {}`）：在你填上它的契约测试目录之前，只检查 spec 本身。UPGRADE.md 会列出它们。
- 原地替换 AGENTS.md 里的规则一节，并更新 hook。之后新增的、或者一直没有导入的 `CLAUDE.md` 和 `GEMINI.md`，会补上导入。
- 重新测量。旧版 init 生成的 warn 级别，一旦对应规则没有问题了就会删掉，规则恢复为 error。处于 error 且有问题的规则会被列出来，并附上调低它们的命令，升级本身从不调低规则。由人设置的级别永远不会被修改。
- 按项目现状重写 `.style/ADOPTION.md`：源码目录、迁移、spec、测试报告，以及每条规则的问题数和它的级别。
- 旧版 init 接入的项目保护的是整个 `.style/`：它的 `protected.json` 会改为保护 `.style/*.json`、`.style/.gitignore` 和 `.style/locks/**`。
- `.style/UPGRADE.md`（只有英文版）列出改了什么；连续运行两次，第二次不会有任何改动。

由旧版 init 接入的项目（带有 `rules/`、`tooling/`、`style.mk`，锁文件在迁移目录旁边），用 `node <style-template>/tooling/scripts/init.mjs path/to/project --upgrade --source=<spec>` 升级：它的级别、布局和锁文件会迁进 `.style/`，复制进来的模板文件会被删除，init 生成的 CODEOWNERS 会改写成针对 `.style/` 的版本。

## 12. 新增技术栈

1. 新建 `stacks/<语言>/`，包含示例领域的正确实现、lint 和格式化配置、契约 helper，以及 `fixtures/`（violations、unformatted、runtime）。
2. 在 `rules/rules.json` 中映射原生 lint 规则，在 `rules/toolchain.json` 中固定工具版本。
3. 把这个技术栈加进 tooling 的配置表：`lib/rules-data.mjs` 里的 helper 名、`verify.mjs` 里的 lint 和测试运行方式、`jobs.yaml` 里的任务入口、Makefile 里它的 `fmt-`、`check-`、`test-db-` 目标、`rules/project.json` 里它的条目，`init.mjs` 里它的标志文件和原生配置；并确认它用到的 `stacks/` 之外的文件都在 `package.json` 的 `files` 里。
4. 把它的配置和 helper 加入 `rules/protected.json`，并重新生成 CODEOWNERS。
5. 反复跑 `make verify`，直到规则表里新技术栈那一列全部打勾。

## 13. CI

建议的配置：

| 时机 | 运行 |
|---|---|
| 每个 pull request | `make check`、`make test-db` |
| 改动了受保护文件的 pull request | 额外运行 `make verify`；`make check-protected` 列出改动的受保护文件，CODEOWNERS 要求审核 |
| 每个 pull request，`make test-db` 之后 | `style lock --ci`：每个测试和迁移都记录在改动提交的锁里，锁里的每个测试都跑了（BE-007、BE-026） |

每个改动在本地自己带上锁的更新：新增的迁移和测试，以及有意删除的测试（作为一次经过评审的修改）。CI 只做检查。合并后没有任何东西写入默认分支，所以 branch protection 不需要开例外，每一次锁的变化都经过评审。

### 有自己构建方式的项目

用 `init` 接入自己代码的项目，用 `style` 系列 script 执行同样的步骤。下面是 GitHub Actions 加 npm 的示例（pnpm 写成 `pnpm style:install`、`pnpm style:lock --ci`；在你们自己的 workflow 里，把每个 action 固定到具体的 commit）：

```yaml
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - run: npm run style:install
      # Only when the specs are generated from the code: `git status` also
      # sees a spec that is new and not committed, which `git diff` misses.
      - run: npm run generate:openapi
      - name: Check the committed API specs match the code
        run: |
          changed=$(git status --porcelain -- 'services/*/openapi.json')
          if [ -n "$changed" ]; then
            echo "$changed"
            git diff -- 'services/*/openapi.json'
            echo "::error::Regenerate the API specs and commit them."
            exit 1
          fi
      - run: npm run style:check
      - run: npm run style:test # the tests, writing their reports to .style/.gates/reports/
      # The full run: every locked test ran, every test that ran is locked,
      # and every migration is recorded (a directory with no lock is skipped).
      - run: npm run style:lock -- --ci
```

锁在开发者自己的机器上、在需要它的那个改动里用一个命令生成：跑完改动涉及的测试后，`style lock` 记录新迁移和新测试。它只追加，所以 agent 也可以运行；本次跑过的测试套件里如果少了已锁定的测试，或有测试被跳过，它会拒绝写入。改名、移动或合并成新测试的，用 `style lock --replace=<旧 id> --by=<新 id>` 记录（多个 `--replace` 可以指向同一个 `--by`）：旧 id 必须已经不再运行，新测试必须跑过并且之前不在锁里，所以已有的测试不能用来顶替被删掉的测试。agent 也运行这个命令，而不是留着旧测试、在旁边再加一个副本；锁文件的 diff 让审查的人看到谁顶替了谁。有意删除、没有新测试顶替的测试，要在它所在的套件跑过之后（或者文件已经删掉），通过 `style lock --accept-removals` 从锁里去掉：这会放松检查，所以是人的决定，protect hook 不允许 agent 运行它。本地运行只检查这次跑过的测试套件，所以跑受影响的测试就够了。两个分支都新增了测试时，`tests.lock` 可能冲突：两边的行都保留即可。

init 会加一个 `style:test` 脚本，运行每个包的测试并输出报告，每个包一个文件，放在 `.style/.gates/reports/ts/` 里（下表的 `<report>`，路径相对于包所在的目录）。项目自己的 `test` 脚本和测试框架的配置都不改：reporter 通过命令行参数传入；测试框架自带的 reporter 写不出文件名时，用模板自己的。workspace 里每个包各有一个，根目录的 `style:test` 依次运行它们。

| 测试框架 | `style:test` |
|---|---|
| Vitest | `STYLE_JUNIT_FILE=<report> vitest run --reporter=default --reporter=<到仓库根目录>/.style/node_modules/style-template/tooling/reporters/vitest-junit.mjs` |
| Jest | `STYLE_JUNIT_FILE=<report> jest --reporters=default --reporters=<到仓库根目录>/.style/node_modules/style-template/tooling/reporters/jest-junit.cjs`（Jest 没有内置的 JUnit reporter） |
| Mocha | `STYLE_JUNIT_FILE=<report> mocha … --reporter <到仓库根目录>/.style/node_modules/style-template/tooling/reporters/mocha-junit.cjs`（同时照常输出 spec 格式；Mocha 自带的 xunit 不写文件名） |
| `node --test` | `mkdir -p <report 所在目录> && node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=<report> …`：node --test 不会创建这个目录，而 `.style/.gates/` 不提交 |
| `bun test` | 只在根目录运行：`mkdir -p .style/.gates/reports/ts && bun test --reporter=junit --reporter-outfile=.style/.gates/reports/ts/root.xml`。Bun 写的文件路径相对于它运行的目录，而在根目录运行 `bun test` 能找到所有包的测试 |

配置里已经输出 JUnit XML 的包，`style:test` 就是它原来的测试命令。其他技术栈：Python 运行 `pytest --junitxml=<report>`（pytest 也能运行 unittest 的测试）；Go 用 `go test -json`；Gradle 和 Maven 本来就输出 JUnit XML。用文件绝对路径命名的测试会换算成项目内的相对路径，所以同一个测试在任何机器上的 id 都一样；用 JS 写的测试保留 `.js` 文件名。

## 14. 常见问题

| 现象 | 原因和处理 |
|---|---|
| 出现上千条 `no-unsafe-*`，以及 `TS2591 … type definitions for node` | lint 使用的 TypeScript 没有加载 `@types/node`（TypeScript 6 改了默认值）。gate 会把它判为环境问题（INFRA）。用项目自己的 TypeScript 来跑 lint，或者在 tsconfig 里加上 `"types": ["node"]`。 |
| `toolchain: golangci-lint is X, pinned Y` | 安装固定的版本，或传入 `GOLANGCI_LINT=…`。不要为了迁就手头的工具去改版本固定。 |
| `could not start Postgres` / `connection refused` | Docker 没启动，或 55432 端口被占用。先 `make db-down` 再重试。 |
| 挪动仓库后 `uv run` 报退出码 126 | 虚拟环境里记着绝对路径，重建即可：`cd stacks/python && rm -rf .venv && uv sync`。 |
| verify 报 `STY-001 did not fire` | 有人对 `fixtures/` 跑了格式化工具。从 git 恢复反面用例，格式化只用 `make fmt`。 |
| 单独跑通过、在 verify 里失败 | 数据库状态被共享。修改区域树的反面用例无论成败，结束时都必须复位。 |
| gate 显示 `STOP` | 读 `.gates/escalation.md`。由人解决原因后，用 `--reset` 解除。 |
| 项目还没准备好时，某条规则就让构建失败 | `style level <id> warn --reason=… --for=90d`（或者直接编辑 `levels.json`），需要经过审核。 |
| agent 的修改被 `BLOCKED` | 文件受保护。应该改代码；如果规则本身有问题，按第 10 节有意修改规则。 |

## 15. 参考

### 15.1 Make 目标

| 目标 | 用途 |
|---|---|
| `fmt` | 格式化本项目的技术栈（`STACKS`，来自 `rules/project.json`） |
| `check` | 本项目技术栈的全部静态检查（下面这些目标） |
| `check-go`、`check-python`、`check-ts`、`check-jvm` | 各技术栈的格式检查和 lint |
| `check-sg` | 自定义 ast-grep 规则，受规则级别控制 |
| `check-db` | 对还没锁定的迁移运行 squawk，以及迁移校验和锁 |
| `check-api` | 规范检查：每个操作都有对应的契约测试 |
| `check-jobs` | 定时任务声明和入口 |
| `db-up`、`db-down` | 启动或删除测试用 Postgres |
| `test-db` | 在 Postgres 上跑本项目技术栈的正确实现测试，然后检查 BE-026：`rules/tests.lock` 里的每个测试仍在运行 |
| `verify`、`verify-fast` | 所有规则的自测（`-fast` 跳过 JVM）；只在模板里运行 |
| `gate-check`、`gate-test-db`、`gate-verify` | 同上，通过 gate 运行，供 agent 使用 |
| `test-gate` | gate 自身的测试 |
| `check-protected` | 在 PR 中列出改动的受保护文件（对比 PR 的目标分支，没有时对比 `origin/HEAD`；可用 `BASE=<ref>` 指定） |
| `lock` | 在改动里记录新迁移，以及跑过的新测试，并提交锁（BE-007、BE-026） |
| `rule` | 一条规则及其原因：`make rule ID=BE-016` |
| `review` | 开 PR 前：给上下文全新的评审者看的评审规则（REV-xxx）简报；`BASE=<ref>` 指定基准分支 |
| `style check`、`style gate`、`style lock`、`style tests`、`style review`、`style sync`、`style upgrade` | 由 `init.mjs` 接入的项目里的同一组检查（见第 11 节） |

### 15.2 Spec 扩展

helper 名统一写成 camelCase。Go 中为 `AssertXxx`，Python 中为 `assert_xxx`，TypeScript 和 Java 中为 `assertXxx`。

| 扩展 | 位置 | 承诺 | 要求的测试 | 规则 |
|---|---|---|---|---|
| `x-list: true` | 操作 | 查询次数固定、分页的列表 | `assertQueryBudget`、`assertPageBounds`；`limit`（上限 100）和 `after` 参数 | BE-008、BE-016 |
| `x-max-page-size-reason: <说明>` | 列表操作 | 说明谁需要拉取大页 | 无；允许 `limit` 上限放宽到 10000 | BE-016 |
| （任意写操作） | post/put/patch/delete | 按 Idempotency-Key 幂等 | `assertIdempotent`、`assertIdempotentEndpoint` | BE-009..013 |
| `x-idempotency: natural` | put/delete | 按语义可重复执行，不需要 key | `assertNaturallyIdempotent` | BE-023 |
| `x-idempotency: natural` + `x-natural-key: <字段>` | post | 按请求中的必填字段去重 | `assertNaturalKeyDedup` | BE-023 |
| `x-idempotency: none` + `x-idempotency-reason: <说明>` | 任意写操作 | 不需要去重（没有副作用，或重复执行无害） | 无；理由需经审核 | BE-009 |
| `security` / `security: []` + `x-public-reason` | 全局或操作 | 谁可以调用 | 每个技术栈一个 `assertRouteCoverage` | BE-017 |
| `x-roles: [...]` | 操作 | 需要的角色（`[]` = 任何已登录用户） | 每个技术栈一个 `assertRoleCoverage` | BE-019 |
| `x-owner-scoped: true` | 操作 | 只能访问自己的资源 | `assertOwnerScoped` | BE-018 |
| `x-row-scope: {attribute, hierarchy}` | 操作 | 只返回调用者范围内的行 | `assertRowScoped` | BE-020 |
| `x-filter: children` | 查询参数 | 过滤只能缩小范围 | `assertScopedFilter` | BE-020 |
| `x-filter: depth` | 查询参数 | 层级从调用者的范围起算 | `assertDepthFilter` | BE-020 |
| `x-filter: search` | 查询参数 | 关键字按字面匹配 | `assertSearchFilter` | BE-025 |
| `x-sort: true` | 查询参数 | 每种排序都能正确分页；游标与排序绑定 | `assertSortedPaging` | BE-016 |
| `x-write-scope: {attribute, hierarchy}` | 操作 | 写入不超出调用者的子树 | `assertScopedWrites` | BE-022 |
| `x-tree: <表>` | 操作 | 写入保持树结构有效，并发下也一样 | `assertTreeIntegrity`、`assertConcurrentTreeWrites` | BE-021、BE-024 |
| `x-tree: {table, roots: true}` | 操作 | 写入树的根节点 | `assertRootRegionWrites` | BE-021、BE-023、BE-024 |

### 15.3 规则目录

| 编号 | 规则 |
|---|---|
| STY-001 | 代码由该语言的格式化工具格式化 |
| STY-002 | import 有序；不使用通配符 import |
| STY-003 | 命名遵循该语言的惯例 |
| STY-004 | lint 抑制注释写明规则并给出理由 |
| STY-005 | 错误从不被静默丢弃 |
| STY-006 | 用结构化日志记录，从不 print |
| STY-007 | 只在配置模块中读取环境变量 |
| STY-008 | 函数复杂度不超过上限（10） |
| STY-009 | 不使用无类型的逃生口（any / Any / interface{}） |
| STY-010 | TODO 要关联工单：TODO(ABC-123) |
| STY-011 | 不写类型检查能证明有错或毫无意义的代码（typescript-eslint strict-type-checked） |
| BE-001 | handler 从不直接访问数据库或 repository |
| BE-002 | SQL 参数化，从不拼接字符串 |
| BE-003 | 对外的 HTTP 调用设置超时 |
| BE-004 | 密钥和凭据从不写进日志 |
| BE-005 | 内部错误信息从不返回给客户端 |
| BE-006 | 迁移使用不会长时间锁表的 Postgres DDL |
| BE-007 | 已执行的迁移从不修改 |
| BE-008 | 列表操作的查询次数固定（无 N+1） |
| BE-009 | 写操作按 Idempotency-Key 幂等 |
| BE-010 | 写接口要求并透传 Idempotency-Key |
| BE-011 | 用同一个 Idempotency-Key 并发重试，只产生一个结果，不报错 |
| BE-012 | 同一个 Idempotency-Key 搭配不同请求体，返回 422 |
| BE-013 | 幂等 key 按调用者隔离 |
| BE-015 | 定时任务有声明，并且跨实例只会单实例运行 |
| BE-016 | 列表操作分页：有上限和默认值的 limit，以及游标 |
| BE-017 | 每个路由都在 spec 中，每个非公开路由都拒绝匿名调用 |
| BE-018 | 按所有者隔离的操作从不暴露其他调用者的资源 |
| BE-019 | 每个操作声明所需角色，缺少角色的调用者得到 403 |
| BE-020 | 按行过滤的操作只返回匹配调用者属性的行，缺少属性时什么都不返回 |
| BE-021 | 层级写入保持树结构有效：无环，不删除带子节点或数据的区域 |
| BE-022 | 带范围的写入严格限制在调用者的子树内 |
| BE-023 | 天然幂等的写操作（PUT、DELETE，或按天然键去重的 POST）可以安全地重复执行 |
| BE-024 | 并发的层级写入不会破坏树结构：无环、无孤儿节点、无 5xx |
| BE-025 | 搜索输入按字面匹配：关键字中的通配符从不扩大匹配范围 |

本表以 `rules/rules.json` 为准，规则的原因见 `rules/RULES.zh-CN.md`。

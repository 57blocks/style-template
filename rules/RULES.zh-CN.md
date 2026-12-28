# 代码风格规则

[English](RULES.md)

每条规则都有一个编号，lint 消息、代码评审和本页都用它。机器可读的版本是 [`rules.json`](rules.json)：它把每个编号映射到各语言中执行该规则的原生规则。`make verify` 证明每个映射都能在 `*/fixtures/violations/` 里故意写的违规上触发，并且正确实现保持干净。

没有工具执行的规则不属于这里。它们在评审清单 [REVIEW.zh-CN.md](REVIEW.zh-CN.md)（REV-xxx）里：`style review` 把它交给评审者。

| 编号 | 规则 |
|---|---|
| STY-001 | 用该语言的格式化工具格式化 |
| STY-002 | import 有序，不用通配符 import |
| STY-003 | 命名遵循该语言的惯例 |
| STY-004 | 抑制注释必须写明规则和理由 |
| STY-005 | 错误绝不被悄悄丢弃 |
| STY-006 | 用 logger 记日志，绝不 print |
| STY-007 | 环境变量只在配置模块中读取 |
| STY-008 | 每个函数复杂度 ≤ 10 |
| STY-009 | 不用无类型的逃生口 |
| STY-010 | TODO 必须写明工单：`TODO(ABC-123)` |
| STY-011 | 类型检查器能证明是错的或无意义的代码，不要写 |
| STY-012 | 条件表达式不嵌套在另一个条件表达式里 |
| STY-013 | 不用魔法数字：0、1、-1 以外的数字要有名字 |
| STY-014 | switch 处理每一种情况 |
| STY-015 | 只捕获具体的错误，绝不捕获所有异常 |

每条规则在每种语言中由哪个工具、哪条原生规则执行，以及证明它的反面用例，见 [ENFORCEMENT.md](ENFORCEMENT.zh-CN.md)，该文件由 `rules.json` 生成。

某个技术栈配置中开启的每条 lint 规则，都在 `rules.json` 中映射到上面的某个编号；开启了却没有编号的规则会让 verify 失败（对 TypeScript 做此检查，因为类型感知的预设会一次开启几十条规则）。

## 后端规则（Gin、FastAPI、NestJS、Spring Boot、Postgres）

这些规则以 `AGENTS.md` 中的分层为前提：handler/controller → service → repository，外部 HTTP 调用放在 platform 模块里。没有固定的目录布局，像 BE-001 这样的规则就无法由工具检查。

| 编号 | 规则 |
|---|---|
| BE-001 | handler 绝不直接访问数据库或 repository |
| BE-002 | SQL 使用参数化，绝不通过字符串拼接 |
| BE-003 | 外部 HTTP 调用必须设置超时 |
| BE-004 | 密钥绝不进入日志 |
| BE-005 | 内部错误信息绝不返回给客户端 |
| BE-006 | 迁移使用不会长时间锁表的 Postgres DDL |
| BE-007 | 已应用的迁移绝不修改 |
| BE-026 | 已记录的测试从不被悄悄删除或跳过 |

各语言的情况见 [ENFORCEMENT.md](ENFORCEMENT.zh-CN.md)。简而言之：BE-001 是 import 规则（depguard、import-linter、`no-restricted-imports`、Checkstyle `ImportControl`）；BE-002 到 BE-005 是 linter 和 ast-grep 规则；BE-006 对 SQL 迁移用 squawk，对 Kysely 迁移用 ast-grep；BE-007 是覆盖 SQL、TypeScript 和 Prisma 迁移的校验和锁。BE-026 也是一把锁：`tests.lock` 记录每个跑过的测试，`make test-db` 之后把各技术栈的测试报告（JUnit XML 或 `go test -json`）与它比对。

BE-004 和 BE-005 是启发式规则：它们匹配名字（`password`、`token`……）和代码形态（`c.JSON` 里的 `err.Error()`）。它们能抓住常见错误，但不是全部。确实需要的例外用带 `STY-004` 理由的抑制注释处理，评审者会看到它。

### 原因

- **BE-001.** 直接查数据库的 handler 绕过了业务规则，而且没有数据库就无法测试传输层。
- **BE-002.** 拼接字符串构造 SQL 是经典的注入漏洞，也是 agent 在"只是按某个字段过滤一下"时最常写出的代码。
- **BE-003.** 没有超时的调用会让一个慢依赖耗尽所有 worker。Go、Java 的默认客户端和 `fetch` 都没有超时。
- **BE-004.** 日志保存得比数据库更久，读的人也更多。
- **BE-005.** 异常信息会泄露表名、SQL、主机名和调用栈细节。完整记入日志；返回固定的消息。
- **BE-006.** 在线上表上，没有默认值的 `ADD COLUMN ... NOT NULL`、非并发的 `CREATE INDEX` 或 `DROP COLUMN` 会长时间持锁，或让正在运行的代码出错。squawk 还要求设置 `lock_timeout` 和 `statement_timeout`。
- **BE-007.** 被修改的迁移已经以旧形式在所有环境运行过；修改只会在新建的数据库上生效，于是各环境逐渐不一致。Flyway 在运行时检查同一件事；这条规则在评审阶段就抓住它。
- **BE-026.** 测试被删除或被跳过后，测试套件依然是绿的，所以"不得为通过检查而放宽测试"不能只靠指令。锁按技术栈记录每个跑过的测试；测试运行后，报告里缺失或被跳过的已锁定测试会让 `make test-db` 失败。新增测试总是允许的；失败的测试仍算存在，因为这次运行已经因它失败。缺少报告说明测试没有运行，gate 把它算作环境问题（infra）。已锁定的测试如果所在的测试套件（文件、包或类）这次没有运行，本地不做检查，所以只跑改动涉及的测试就够了。改动用 `style lock`（`make lock`）记录新增的测试并提交锁；它只追加，所以 agent 也可以运行。有意删除的测试通过 `style lock --accept-removals` 从锁里去掉：这是人的决定，protect hook 不允许 agent 运行它。CI 的全量运行用 `style lock --ci` 检查：锁里的每个测试都跑了，跑过的每个测试都在锁里。改名、移动或合并成新测试的，用 `style lock --replace=<旧 id> --by=<新 id>` 记录：旧 id 已经不再运行，新测试跑过并且之前不在锁里，旧 id 才会被换掉。已记录的测试只有在新测试顶替它时才会离开锁，所以 agent 可以运行这个命令；锁文件的 diff 让审查的人看到谁顶替了谁。已有的测试不能用来顶替被删掉的测试。对于 init 接入的、有自己测试命令的项目，`.style/ADOPTION.md`（第 7 步）给出每个技术栈的测试命令要加的参数，让它写出报告。

### 由测试证明的规则（BE-008 到 BE-025）

N+1 查询和幂等性在源码里看不出来；只有代码对着数据库运行时才会暴露。它们分三层执行：

1. **spec 写明必须测试什么。** `contracts/api/openapi.yaml` 用 `x-list: true` 标记列表操作；每个 post/put/patch/delete 都是写操作。`tooling/scripts/check-api-tests.mjs`（`make check` 的一部分）在以下情况下失败：任一技术栈的测试中，某个列表操作缺少 `assertQueryBudget(…"operationId"…)` 调用，或某个写操作缺少 `assertIdempotent(…"operationId"…)` 调用，或某个写操作缺少 `assertIdempotentEndpoint(…"operationId"…)` 调用。
2. **helper 负责测量，测试只负责接线。**
   - `assertQueryBudget` 先写入 1 行、再写入 10 行，分别统计列表时发出的 SQL 语句数。10 行比 1 行发出更多语句就是 N+1；超出预算也会失败。它还检查列表返回了写入的行，所以什么都不列出的测试无法通过。
   - `assertIdempotent` 用同一个幂等键发送两次相同的写请求，要求只存储一行、只得到一个结果；再用另一个键，要求得到不同的结果，所以什么都不写的测试无法通过。
   - `assertIdempotentEndpoint`（BE-010）通过框架用真实 HTTP 请求做同样的事：没有 `Idempotency-Key` 请求头必须返回 4xx，相同请求头发两次必须只存储一行、得到同一个 id。仅靠 BE-009 看不到一个忽略请求头、自己编造键的 handler：repository 是幂等的，端点却不是。
   - 接着同一个 helper 用同一个键同时发送 10 次请求，就像客户端在超时后重试那样（BE-011）：每个响应都必须是 2xx 且 id 相同，并且只存储一行。先查后插的实现（按键 SELECT，不存在就 INSERT）能通过所有顺序检查，却在这里失败：竞争的请求都没查到记录，输掉的请求撞上唯一索引。`INSERT … ON CONFLICT DO NOTHING` 能通过。
   - 在此之前，它会用另一个请求体复用同一个键（BE-012）。这是客户端的 bug，不是重试：端点必须返回 422，不改动已存储的订单，并且对原始请求体仍返回原来的结果。正确实现在键旁边存储一个指纹（规范化请求的 sha256，而不是原始字节的，所以 JSON 格式无关紧要）（`orders.idempotency_fingerprint`，迁移 V5），重复请求时进行比较。
   - 然后 Bob 用另一个请求体发送 Alice 的键（BE-013）。键由客户端选择，所以两个调用方迟早会撞键：Bob 必须得到他自己的新订单，而不是 Alice 的，也不能得到一个会告诉他"她的键存在"的 422。键在 `(idempotency_scope, idempotency_key)` 上唯一（迁移 V6），scope 就是调用方（`X-User-Id` 代替真实的身份认证）。

#### 分页（BE-016）

每个列表操作都用有上限的 `limit` 和 `after` 游标分页。

- **在 spec 中**（`make check-api`）：`limit` 有 `minimum >= 1`、`default`，以及不超过 100 的 `maximum`（lint 中的 `MAX_PAGE_SIZE`）；`after` 必须存在。缺少它们的列表操作会被报告。
- **在运行时**（`assertPageBounds`，通过框架）：有 150 行时，不传 `limit` 返回默认的 20 行；`limit=100` 返回 100 行；`limit=101`、`0`、`-1`、`abc` 和 `after=-1` 返回 4xx；以 `limit=100` 沿 `nextAfter` 翻页，每行恰好访问一次并会停止。反面用例：一个接受任意 limit 的端点，以及一个不传 limit 时返回全部数据的端点（大多数客户端都不传）。
- 边界在 service 中也会检查，而不只在 handler 中，所以任何调用方都不能向 repository 要整张表。分页使用 keyset（`WHERE id > after ORDER BY id`），第 1000 页和第 1 页成本相同。
- 越界的响应可以是任何 4xx：FastAPI 自带的校验返回 422，其他技术栈返回 400。

#### 授权（BE-017、BE-018）

**BE-017：每条路由都在 spec 中，每条非公开路由都拒绝匿名调用方。** 认证统一施加于所有路由，显式声明例外：gin 的 `RequireCaller()` 路由组、FastAPI 路由器级别的 `Depends(require_caller)`、Nest 全局 `APP_GUARD` 配合 `@Public()`、Spring 在 `WebConfig` 中注册的 `CallerInterceptor` 配合 `@PublicEndpoint`。新端点无需有人记得去保护，就自动受到保护。

- **在 spec 中**（`make check-api`）：每个操作都有安全要求（全局的 `security` 或自己的）；公开操作写 `security: []` 并给出 `x-public-reason`。每个技术栈都必须有 `assertRouteCoverage` 测试。
- **在运行时**（`assertRouteCoverage`）：测试列出框架*实际*注册的路由（gin 的 `Routes()`、FastAPI 的路由树、Nest controller 元数据、Spring 的 `@RequestMapping`），然后要求：每条路由都必须是 spec 中的一个操作（未记录的路由就是未审计的路由），每个操作都必须有路由提供服务，每个受保护的操作都必须对匿名请求返回 401。它读取的就是 lint 读取的那份 `contracts/api/openapi.yaml`。反面用例：未经认证层注册的 handler，外加一个未记录的 `/admin/stats`。

**BE-018：按所有者限定的操作绝不暴露其他调用方的数据。** 标记为 `x-owner-scoped` 的操作在查询本身中按调用方过滤（`WHERE owner_id = $caller`，迁移 V7）。`assertOwnerScoped`：Alice 创建一个订单并能看到它；Bob 必须看不到，而且他查询她的 id 得到的响应必须与查询一个不存在的 id 相同（都是 404），否则这个差异会告诉他哪些 id 是真实的。反面用例：只按 id 查找。

**BE-019：每个操作声明它需要的角色；缺少角色的调用方得到 403。** 每个操作在 spec 中都有 `x-roles`：`[]` 表示任何已登录的调用方，`GET /admin/orders/{id}` 则是 `[admin]`（可查任何调用方的订单，供客服使用；它不按所有者限定，所以需要角色）。角色在路由旁声明，绝不在 handler 内部手工检查：gin 在 `/admin` 路由组上用 `RequireRole(...)`，FastAPI 在 admin 路由器上用 `Depends(require_role(...))`，Nest 用由全局 guard 读取的 `@Roles(...)`，Spring 用由 `CallerInterceptor` 读取的 `@RequiresRole(...)`。

- **在 spec 中**（`make check-api`）：每个操作都有 `x-roles` 列表；公开操作不能要求角色；每个技术栈都有 `assertRoleCoverage` 测试。
- **在运行时**（`assertRoleCoverage`，基于与 BE-017 相同的真实路由清单）：对每个受保护的操作，没有任何角色的已登录调用方在 `x-roles` 非空时得到 403，在其为空时*不*得到 403（否则说明代码要求了 spec 没列出的角色）；持有所需角色的调用方既不得到 401 也不得到 403。401 的意思是"你是谁？"，403 的意思是"你不可以"。反面用例：admin 路由有身份认证，但没有角色检查。

**BE-020：按行范围限定的操作只显示调用方范围内的行，调用方没有范围时什么都不显示。** 角色决定调用方能否使用某个操作；行范围决定进入后能看到哪些行。`GET /support/orders/{id}` 需要 `support` 角色（BE-019），并声明 `x-row-scope: { attribute: region, hierarchy: regions }`：

- 一个调用方可以覆盖**多个区域**（`X-User-Region: us,eu-west`，代替 token 中的 claim）。
- 区域在 `regions` 表中构成一棵**树**（迁移 V9：eu → eu-west、eu-central；us → us-east）。覆盖一个区域即覆盖其整棵子树：`eu` 的管理者能看到 eu-west 和 eu-central 的订单。但绝不向上：`eu-west` 的人员看不到挂在 `eu` 级别的订单。
- 范围在 SQL 中用对 `regions` 的递归 CTE 计算，从调用方的区域代码出发，沿 `parent → child` 遍历；未知代码和空列表得到空范围，并且 service 在查询前就拒绝空列表。订单带有 `region`（迁移 V8，由履约环节设置）。

- **在 spec 中**（`make check-api`）：每个 `x-row-scope` 操作在每个技术栈中都有 `assertRowScoped(…"operationId"…)` 测试。
- **在运行时**（`assertRowScoped`）：一个 eu-west 订单必须对覆盖 `[eu-west]`、`[eu]` 和 `[us, eu-west]` 的调用方可见；对 `[eu-central]`、`[us]`、`[eu-west-9]`（未知）和 `[]` 隐藏；一个 eu 级别的订单对 `[eu-west]` 隐藏。隐藏时的响应与行不存在时相同。

每个技术栈有五个反面用例，每个都恰好被针对它的那项检查抓住：

| 错误的查找方式 | 被谁抓住 |
|---|---|
| 从不过滤 | 每个"应隐藏"的用例 |
| 只在调用方有区域时才过滤 | `[]` 看到了该行 |
| 只读第一个区域 | `[us, eu-west]` 看不到它 |
| 精确匹配，忽略树结构 | `[eu]` 看不到 eu-west 的行 |
| 向上遍历树 | `[eu]` 看不到它，而 `[eu-west]` 看到了 eu 的行 |

#### 管理区域树（BE-021、BE-022、BE-023）

`PUT /admin/regions/{code}`（创建，或移动到新的父节点下）和 `DELETE /admin/regions/{code}` 需要 `region-admin` 角色（BE-019）。覆盖区域 R 的管理员只能在 R **严格之下**操作。

**BE-021：写操作保持树仍是一棵树。** 把一个区域移到它自己的后代（或它自身）之下返回 409；删除仍有子区域或订单的区域返回 409；被拒绝的写操作不做任何改动。（spec 中的 `x-tree: regions`；`assertTreeIntegrity`。）

**BE-022：受范围限定的写操作不超出调用方的子树。** 目标区域和新的父区域都必须位于 R 的子树中，而 R 中的区域本身是只读的：`eu-west` 管理员可以创建 `eu-west-b`，但不能移动或删除 `eu-west`，否则他们就能逃出自己的范围。范围之外的一切都返回 404，与区域不存在时相同，且不做任何改动；不覆盖任何区域的调用方什么都写不了。（`x-write-scope`；`assertScopedWrites`。）

**BE-023：天然幂等的写操作。** 把资源设为某个状态的 PUT 以及 DELETE，无需 Idempotency-Key 即可安全重复：同一个 PUT 发两次，依次返回 201 和 200，且只有一个区域；重复的 DELETE 返回 404，而不是错误。这类操作标记为 `x-idempotency: natural`（仅限 PUT 或 DELETE；lint 拒绝把它用在 POST 上，因为 POST 每次都会创建新东西），它们不受基于键的规则（BE-009..014）约束，改为需要 `assertNaturallyIdempotent`。

每个技术栈的反面用例都通过同一个测试装置实现，每次关掉一项检查：不做完整性检查（BE-021）、不做范围检查（BE-022）、被覆盖的区域可写（BE-022）、用普通 INSERT 代替 upsert（BE-023）。所有检查都开启的装置也会运行并且必须通过，这样失败的变体是因为缺少那项检查而失败，而不是因为装置本身有错。

#### 过滤受范围限定的列表（BE-020）

`GET /admin/regions?parent=<code>` 只列出该区域的直接子区域。在按行范围限定的列表上加过滤，是范围最容易泄露的地方：普通列表是受限定的，后来加的过滤却对整张表执行 `WHERE parent = :p`。所以 lint 要求：对 `x-row-scope` 操作中除 `limit` 和 `after` 之外的每个查询参数，每个技术栈都要有 `assertScopedFilter(…"operationId", "param"…)` 测试。

这个 helper 检查：`parent=eu-west` 恰好返回直接子节点（不含孙节点）；覆盖 `eu-west` 的调用方用 `parent=eu` 时只得到 `eu-west`（不含其兄弟 `eu-central`），用 `parent=us` 时什么都得不到，且响应与查询不存在的区域相同；没有范围的调用方什么都得不到；无效值返回 4xx；每次一行地翻页时过滤保持有效。在每个技术栈中，过滤条件都放进与子树计算相同的查询里（`... FROM scope WHERE parent = :p`），所以它只能缩小范围。反面用例让普通列表保持受限定，却在整张表上回答过滤请求；BE-020 会抓住它。

#### 深度过滤（BE-020）

`GET /admin/regions?depth=N` 只列出位于某个被覆盖区域之下至多 N 层的区域（`depth=0` 即被覆盖区域本身；最大为 10；不能与 `parent` 同时使用）。深度从调用方的区域开始计算，绝不从树顶开始：如果一个 bug 把深度当作树本身的属性来计算，覆盖 `eu-west` 的调用方就会看到 `eu`、`us` 及其子节点。

每个过滤参数都要声明自己的类型（在参数上写 `x-filter: children` 或 `x-filter: depth`），lint 会要求对应的测试：深度过滤用 `assertDepthFilter`，其他过滤用 `assertScopedFilter`。`assertDepthFilter` 在 `eu-west` 下有一个子节点和一个孙节点的树上逐层检查。它还检查：覆盖 `eu-west` 的调用方无论深度多大，都看不到其父节点或兄弟节点；位于两个被覆盖区域（`eu` 和 `eu-west`）之下的区域只列出一次；没有范围的调用方什么都看不到；无效的深度以及 `depth` 与 `parent` 同时使用返回 4xx；翻页时过滤保持有效。范围相关的用例放在最前面，因为 pytest、`node:test` 和 JUnit 遇到第一个失败就停止，而范围泄露必须以 BE-020 报告。查询用 `UNION ALL` 和一个深度列遍历子树，然后每个区域只列出一次（`DISTINCT`）。

#### 对分页列表排序（BE-016）

`GET /admin/regions?sort=` 接受 `code`（默认）、`-code`、`parent` 或 `-parent`（按 parent 排序，相同时再按 code；开头的 `-` 反转整个顺序）。keyset 分页必须跟随排序：用 `-code` 时下一页是 `code < last`，用 `parent` 时是 `(parent, code) > (last parent, last code)`。只保存最后一个 code 的游标在一种排序下能正确分页，在其他所有排序下都会重复或跳过行。所以 `after` 是一个不透明游标（sort、最后的 parent 和最后的 code 的 base64url 编码），spec 不给它指定 pattern。service 拒绝为其他排序签发的游标（400）。

排序参数标记为 `x-sort: true`，lint 要求为它编写 `assertSortedPaging(…"operationId", "param"…)` 测试。这个 helper 构造一棵有相同 parent 的树，对每种排序分别检查完整结果和每次两行的翻页结果（行相同、顺序相同、每行一次）。它还检查：不传 sort 即按 code 排序；未知的 sort、格式错误的游标和来自其他排序的游标返回 4xx；以及最先检查的一点：排序不会扩大调用方的范围（BE-020）。排序参数不是过滤参数，所以过滤规则会跳过它们。

对每个请求，查询都保持为同一条固定语句：sort 在四个 `ORDER BY CASE …` 分支及其 keyset 条件中选择，而不是拼接进 SQL（那会违反 BE-002）。行在子查询中去重，因为 `SELECT DISTINCT` 无法按其 select 列表之外的表达式排序。反面用例按要求排序，但始终用 `code > after` 分页；除 `code` 外的每种排序下 BE-016 都会抓住它。

#### 关键词搜索（BE-025）

`GET /admin/regions?q=` 保留 code 包含该关键词的区域，忽略大小写（1 到 30 个字符，可与其他过滤和任何排序组合）。常见写法 `code LIKE '%' || :q || '%'` 是参数化的，能通过 BE-002，但关键词中的 `%` 和 `_` 仍是通配符：`q=_` 会匹配所有区域。这就是一条新的运行时规则 BE-025：搜索输入按字面匹配。每个技术栈都使用 `strpos(code, lower(:q))
> 0`，这是一个纯子串判断，没有需要转义的模式语言。（如果确实需要 LIKE，比如为了用上索引，就转义 `\`、`%` 和 `_`，并加上 `ESCAPE '\'`。）

标记为 `x-filter: search` 的参数，无论操作是否按行范围限定，都需要 `assertSearchFilter(…"operationId", "param"…)` 测试。这个 helper 先检查范围（覆盖 `eu-west` 的调用方搜索 `eu` 只看到自己的子树；没有范围则什么都看不到；BE-020）。然后检查 `_`、`%`、`e_` 和反斜杠什么都匹配不到（BE-025）。再检查子串、大小写、30 个字符的上限，以及翻页时搜索保持有效。反面用例用未转义的 LIKE 搜索，范围和分页都正确；BE-025 会抓住它。

#### 按自然键去重的 POST（BE-023）

有些 POST 自带身份标识：支付处理方用自己的参考号上报一笔支付，并在得到响应之前不断重试，也会并发重试。这样的操作不需要 Idempotency-Key。spec 将其标记为 `x-idempotency: natural` 并带上 `x-natural-key: <field>`，该字段必须是 JSON 请求体中的必填字段，否则这个键什么也去重不了。此时 lint 要求的是 `assertNaturalKeyDedup`，而不是基于键的测试（BE-009..014）。没有 `x-natural-key` 的 natural POST 仍会被拒绝。

这个 helper 是通用的：`send(key, variant)` 发送请求并返回状态码和资源 id，`stored(key)` 统计带有该键的行数。它检查五件事：

- 第一个请求返回 201；
- 再次发送相同请求返回 200 且 id 相同，不存储新数据；
- 同一个键配另一个请求体返回 409 或 422；
- 用一个新键同时发出十个首次请求，全部返回 2xx、id 相同，且只存储一行；
- 不同的键对应不同的资源。

示例是 `POST /payments`（recordPayment，角色 `payment-processor`），依靠唯一的 `payment_ref`（V12）和 `INSERT … ON CONFLICT
(payment_ref) DO NOTHING RETURNING id`，随后读取已存储的行进行比较。反面用例是最可能犯的错误：普通 INSERT，遇到唯一约束冲突时返回 409。这样，重试一笔已记录支付的处理方会被告知支付失败，而且所有并发副本中除一个外都会得到 409。

#### 创建和删除顶级区域（BE-021、BE-023、BE-024）

`PUT /admin/root-regions/{code}`（putRootRegion）需要 `region-root-admin` 角色：区域管理员只能在自己覆盖的区域严格之下写入，所以没有哪个区域管理员能添加根节点。它只能创建：新 code 返回 201，重复请求返回 200（天然幂等），已存在于某个父节点下的 code 返回 409。它绝不把区域移到顶层，因为那会把该区域及其子树移出所有管理员的范围；移动仍由 putRegion 负责。它与其他所有树写操作在同一把树锁内运行。

spec 将其标记为 `x-tree: { table: regions, roots: true }`。环检测和移动的 helper 不适用于根节点，所以对根节点写操作，lint 改为要求 `assertRootRegionWrites`。这个 helper 检查重复请求、409（以及没有任何东西被移动），还有两种竞争：根节点创建与区域管理员在 `eu` 下创建相同 code 的竞争，以及同一 code 的两次根节点创建。每种竞争都必须恰好创建一次该区域，且绝不返回 5xx。反面用例用 upsert（`ON CONFLICT DO UPDATE SET parent =
NULL`）创建根节点，这会悄悄把 `eu-west` 移到顶层；BE-021 会抓住它。

`DELETE /admin/root-regions/{code}`（deleteRootRegion）使用同一个角色。它只删除空的顶级区域：返回 204，重复请求返回 404。有子区域或订单的根节点返回 409，子区域在这里返回 404，因为子区域归 deleteRegion 管，在区域管理员的范围内。它在树锁内检查和删除，而 `regions.parent` 和 `orders.region` 上的外键会把检查之后才插入的子节点或订单变成 409，绝不变成 500。`assertRootRegionWrites` 同时接受这两个操作：它也检查这些删除，并让根节点删除与区域管理员在其下创建子节点相互竞争（不留孤儿节点，不出现 5xx）。

反面用例把草率的创建与普通的 `DELETE` 配对。第二个变体认真创建、普通删除，因为 Python、TS 和 Java 在第一个失败的断言处停止：没有它，在这些技术栈中就永远无法证明删除检查会触发。

在身份提供方把某个新根区域授予某位管理员之前（`X-User-Region`），没有人覆盖这个新根节点。

#### 列出区域（BE-008、BE-016、BE-020）

`GET /admin/regions`（listRegions）是区域管理的读取端。它本身不引入新规则：它是列表（`x-list`）并按行范围限定（`x-row-scope`），所以 lint 已经要求每个技术栈为它写查询预算、分页和行范围测试。区域位于调用方的子树中（包括被覆盖的区域，它们只读而非隐藏）即为"在范围内"。它按 code 分页（`after` 是上一页最后一个 code），所以分页 helper 把键和游标都当作文本处理：整数 id 和字符串 code 的分页方式相同，而不可能是游标的值（`after=-1`）仍返回 4xx。反面用例列出整张表，分页正确；BE-020 会抓住它。

#### 对树的并发写（BE-024）

BE-021 和 BE-022 所做的每项检查，只有在检查和写入之间没人改动树时才成立。两个管理员同时把 a 移到 b 下、把 b 移到 a 下，都能通过环检测，合起来却形成一个环。所以每个树写操作都在一个事务中运行，先获取整棵树的事务级 advisory lock（`pg_advisory_xact_lock(4815162343)`），再检查，再写入。树写操作很少，所以整棵树一把锁比行锁（需要锁住每个祖先）更简单，代价也微不足道；SERIALIZABLE 也可行，但会把每次竞争失败变成一个重试循环。

订单的写入不持有树锁，所以一个区域可能在占用检查和删除之间新增订单。外键 `orders_region_fkey`（V10 以 `NOT VALID` 添加，V11 再校验，所以两步都不会阻塞大表上的写入）会拒绝这次删除，service 把它转为 409 而不是 500。

`assertConcurrentTreeWrites` 在一个起跑屏障后让两种情况竞争若干次：两个交叉移动至多一个成功且不留下环，删除与创建子节点竞争时不留孤儿节点，并且没有任何 5xx。反面用例是关掉锁、并在检查和写入之间加 50 ms 停顿（真实服务会有的延迟）的正确实现测试装置；开着锁加同样的停顿必须通过，这样起作用的正是那把锁。

TS 测试启动真实的 `AppModule`（含 guard），而不是在测试中拼装的模块，所以被测的接线就是上线的那一套。

#### 定时任务（BE-015）

定时任务在 [`contracts/deploy/jobs.yaml`](../deploy/jobs.yaml) 中声明：名称、cron 调度表达式、它自己的 advisory lock id，以及每个技术栈一个只运行一次的入口（一个 `cmd/` 二进制、`python -m`、一个编译后的 Node 脚本、一个 Gradle `JavaExec` 任务）。任何调度器都可以运行这些命令；`tooling/scripts/render-cronjobs.mjs <stack> --image …` 会渲染出 Kubernetes CronJob（`concurrencyPolicy: Forbid`）。模板自己不声明任何任务。

任务通过所在技术栈的单实例运行 helper 来做它的工作（`internal/platform/singleflight`、`app/platform/single_flight.py`、`src/platform/single-flight.ts`、`com.example.platform.SingleFlight`）。helper 固定一个连接，通过锁 repository 在这个连接上拿锁（加锁语句也是 SQL，所以和其他 SQL 一样放在 repository 里）；另一个实例持有锁时跳过，并且即使工作失败也在同一个连接上释放锁。

- **静态检查**（`make check-jobs`，包含在 `make check` 中）：每个任务都有调度表达式，以及一个不和其他任务共用的 lock id；每个技术栈都有入口文件。
- **在运行时**（`assertSingleFlight`）：每个技术栈的 helper 运行一个只存在于测试中的任务。另一个会话持有锁时，运行必须跳过且不做任何改动；锁空闲时必须运行；运行后 `pg_locks` 必须显示没有持有者。反面用例：不加锁的任务，以及从不释放锁的任务。
- **实际运行**：`make verify` 对测试数据库运行 `jobs.yaml` 中的每个入口命令，因此可以确认调度器的命令能用。

既然 CronJob 已经禁止重叠，为什么还要锁：`Forbid` 只管一个集群中的一个 CronJob。两个集群、一次手动运行，或在每个副本进程内调度的同一任务，仍会重叠。
   计数在驱动层完成：pgx `QueryTracer`（Go）、SQLAlchemy 的 `before_cursor_execute`（Python）、包装过的 `pool.query`（TS）、JDBC `Connection` 代理（Java）。
3. **helper 本身也经过测试。** 每个技术栈在 `fixtures/runtime` 中都有一个故意写错的 repository（逐行加载条目；插入时忽略键）。`make verify` 对它运行同样的 helper，并要求断言失败时报出 BE-008 和 BE-009。一个错误的端点（从不读取请求头）必须以 BE-010 失败；一个先查后插的端点（两条语句之间有 50 ms 停顿，模拟生产环境延迟）必须以 BE-011 失败；一个只按请求头作键的端点（ON CONFLICT，没有指纹）必须以 BE-012 失败；所有人共用一个 scope 调用的正确实现服务必须以 BE-013 失败。

| | Go | Python | TS | Java |
|---|---|---|---|---|
| Repository 测试 | `internal/repository/order_repository_test.go` | `tests/test_order_repository.py` | `test/orders.repository.test.ts` | `OrderRepositoryTest.java` |
| 端点测试（BE-010） | `internal/http/order_handler_test.go`（httptest） | `tests/test_orders_api.py`（httpx ASGI） | `test/orders.api.test.ts`（Nest testing） | `OrderControllerTest.java`（MockMvc） |
| 反面用例 | `fixtures/runtime/bad_*_test.go` | `fixtures/runtime/test_bad_*.py` | `fixtures/runtime/bad.*.test.ts` | `fixtures/runtime/java/.../Bad*Test.java` |

仍未覆盖：超出 spec 中 `maximum` 的分页上限，以及授权覆盖。

## 适配已有代码

这些规则在已有的 NestJS 服务上运行过（pg、Kysely、Prisma；迁移用 SQL 和 TypeScript 编写）。下面是规则接受的写法：它们让已有项目遵守规则，又不去报告项目无法选择的东西。

- **误报修好后保持修好。** 标记为 `expect-clean: ID` 的反面用例行必须不出现该规则的任何报告。
- **BE-001 认识各种数据库库。** TypeScript controller 不能 import pg、postgres、mysql2、better-sqlite3、TypeORM、Prisma、Knex、Kysely、Drizzle、Sequelize、MikroORM 或 Mongoose，也不能 import repository。仅类型的 import（`import type { Row } …`）是允许的：它不增加运行时依赖。
- **BE-002 有一个说明理由的例外。** 有些 SQL 不能使用绑定参数（`CREATE SUBSCRIPTION … CONNECTION '…'`、由常量生成的 DDL 列清单）。语句正上方的 `// BE-002: <reason>` 注释告诉 TypeScript 规则有人检查过它；理由为空仍会被报告。
- **STY-003 不管那些不由你选择的名字。** 装饰器工厂是 PascalCase（`IsHttpUrl`）。类型属性和 DTO 类属性照搬外部数据：AWS SDK 的结构（`TagKey`）、线上传输格式（`pay_to`、`job_id`）、环境变量（`NODE_ENV`）。当作类型使用的常量可以是 PascalCase：由工厂生成的客户端构造器（`const CredentialsClient = makeGenericClientConstructor(…)`）、schema。保存函数的常量用 camelCase 或 PascalCase，绝不用 UPPER_CASE（是 `notFound`，不是 `NOT_FOUND`）。你自己的函数、方法和变量仍会被检查。
- **每条开启的 TypeScript lint 规则都有编号。** `strict-type-checked` 的规则映射到 STY-004（注释指令）、STY-005（promise 和错误）、STY-009（`no-unsafe-*`、非空断言）和 STY-011。开启没有编号的规则会被 verify 拒绝。`no-unsafe-class-instance-assignment` 已关闭：在需要类类型的地方传对象字面量，正是 Nest 接收选项的方式。
- **测试放在项目原本放测试的地方。** `*.test.ts`、`*-test.ts`、`*.spec.ts` 以及 `test/` 或 `tests/` 目录适用测试规则：那里允许 `console`、复杂度、`!` 和类型宽松的测试数据。
- **STY-007（TS）接受常见的配置文件名**：`config/`、`config.*`、`*.config.*`、`env.*`、`*-env.*`、`*.env.*`。在语句、字段或装饰器上方的 `// STY-007: <reason>` 注释，可以覆盖配置模块处理不了的情况：在模块加载时、依赖注入尚未存在时就被求值的装饰器参数。
- **入口文件不豁免 STY-007。** 读取 `process.env.NODE_ENV === "test"` 的入口文件（为了让 logger 静默，或在测试 import `main.ts` 时不监听）是在生产代码里放了测试分支；豁免入口文件还会让它们绕过配置模块的检查读取密钥。修法是结构性的：`src/app.ts` 导出 `createApp({ logger, databaseUrl })`；`src/main.ts` 加载配置、调用它并开始监听，没有任何分支；测试自己构建 app（`createApp({ logger: false, databaseUrl })`，或用 `Test.createTestingModule` 覆盖 provider），从不 import `main.ts`。STY-007 的报错消息也是这么说的。
- **用项目自己的 TypeScript 来 lint 项目。** TypeScript 6 不会加载 `@types/node`，除非 `types` 中写明了它，所以用 TS 6 lint 一个 TS 5 项目时，每个 `Buffer` 和 `process` 都被报告为无法解析，`no-unsafe-*` 又把它放大成上千条报告。gate 把 TS2591（"Do you need to install type definitions for node"）归为 INFRA，所以 agent 会去修环境而不是改代码。请用项目自己的 TypeScript，或在其 tsconfig 中写明 `types`。
- **无论用什么语言写，迁移都会被锁定。** 校验和锁（BE-007）覆盖任何以迁移方式命名的文件（`V3__x.sql`、`0012_x.ts`、`.js`、`.py`）；列出它们的 `index.ts` 不被锁定。以迁移方式命名、包含 `migration.sql` 的目录（Prisma）以 `<dir>/migration.sql` 的形式被锁定；`migration_lock.toml` 不是迁移。
- **Kysely 和 Prisma 迁移也按 BE-006 检查。** 五条 ast-grep 规则检查 `**/migrations/**` 下的 Kysely 迁移：在已有表上不带 CONCURRENTLY 建索引、没有 `lock_timeout`、`addForeignKeyConstraint`、`setNotNull()` 和 `setDataType()`。在同一迁移中新建的表上建索引没问题。Prisma 生成的 `CREATE INDEX` 不带 CONCURRENTLY：用 `prisma migrate dev --create-only` 创建迁移，然后编辑 SQL。CONCURRENTLY 能否执行，取决于你的迁移执行器是否把文件包在一个事务里；如果是，就给这个索引单独一个迁移。
- **按操作设置分页上限。** 在带有 `x-max-page-size-reason`（说明谁会翻页读取它，例如另一个服务读取的批量端点）的操作上，`limit` 可以超过 100，最高到 10,000。没有理由时上限是 100。
- **生成的 spec。** spec lint 既能读 YAML 也能读 JSON，所以 `@nestjs/swagger` 或 springdoc 导出的 spec 也可以检查：`make check-api SPEC=build/openapi.json`。verify 会把正确实现的 spec 以 JSON 形式再 lint 一次。操作扩展由生成器产生（Nest：`@ApiExtension('x-list', true)`）；如果生成器无法输出参数扩展（`x-filter`、`x-sort`），可能需要由导出脚本添加。
- **spec lint 适配已有项目。** `--tests=<stack>=<dir>` 从项目自己的目录读取某个技术栈的测试；`--spec-only` 只检查 spec 声明的内容，适用于还没有契约测试的项目。不需要去重的写操作（没有副作用的 POST、重复上传无害的上传）用 `x-idempotency: none` 加上必填的 `x-idempotency-reason` 来说明。按请求中某个字段去重的 POST 是 `x-idempotency: natural`（BE-023，见"按自然键去重的 POST"）。

## Node 库

TypeScript 规则针对的是危险的调用本身，不管是哪个库发出的：

| 规则 | 什么情况会报 | 覆盖的库 |
|---|---|---|
| BE-001 | handler 文件 import 了数据库库或 repository（只 import 类型没问题） | pg、pg-promise、postgres.js、mysql2、better-sqlite3、Prisma、TypeORM、Kysely、Knex、Drizzle、Sequelize、MikroORM、Mongoose、Slonik、Objection |
| BE-002 | 用 `${…}` 或 `+` 拼出来的 SQL 文本传给了原始 SQL 入口 | `query`/`execute`（pg、mysql2）、Knex 的 `raw`/`whereRaw`/`orderByRaw`/…、Kysely 和 Drizzle 的 `sql.raw`/`sql.lit`、postgres.js 的 `unsafe`、Sequelize 的 `literal`、TypeORM 的 `where`/`andWhere`/`having`、Prisma 的 `Prisma.raw`/`$queryRawUnsafe`。标签模板（`` sql`…` ``、`` $queryRaw`…` ``）会绑定参数，是安全的，带类型参数的（`` sql<T>`…` ``）也一样 |
| BE-003 | 出站请求没有设置超时或 AbortSignal | `fetch`；axios（`get`、`post`……、`axios(config)`、`axios.create`）；got（`got(url)`、`got.extend`）。以变量形式传入的配置不做判断。测试文件不检查 |
| BE-005 | 响应里带上了错误的 `message` 或 `stack` | Nest 的 exception；`res.json/send`、`reply.send`、`c.json`（Express、Fastify、Koa、Hono） |
| BE-006 | 迁移里有会锁表的 DDL | Kysely 和 Knex 的 schema builder、Sequelize 的 queryInterface（ast-grep）；SQL 文件，包括 Prisma 和 Drizzle 的，以及 TypeORM 的 `queryRunner.query`、`knex.raw` 和 `sequelize.query` 里的 SQL 文本（squawk，通过 `check-sql`） |

BE-001 和 BE-005 只检查 handler 文件：Nest controller，以及默认的 `routes/`、`handlers/`、`controllers/` 目录和 `*.routes.ts`、`*.router.ts`、`*.handler.ts` 文件。handler 放在别处的项目，在 `.style/project.json` 的 `layers.handlers` 里列出这些文件；`style check` 会改用这些 glob。如果没有任何文件匹配，init 会提示出来，这样这两条规则就不会因为什么都没检查而"通过"。init 也能识别 TypeORM 的 `migration/` 和 Drizzle 的 `drizzle/`（根据其中的 `meta/_journal.json`）迁移目录。

`stacks/ts/test/contract.ts` 里的契约 helper 不 import 任何 web 框架。它们用 `fetch` 对一个 URL 发 HTTP 请求；只有 `assertRouteCoverage` 和 `assertRoleCoverage` 需要的"应用实际提供了哪些路由"（BE-017、BE-019）来自框架：Nest 用 `routesOf(controllers)`，Express 4 和 5 用 `routesOfExpress(app)`（包括挂载的子 router），Fastify 用 `collectFastifyRoutes(app)`，要在注册路由之前调用（包括 prefix；Fastify 为每个 GET 自动加的 HEAD 路由不计入）。`test/frameworks.test.ts` 在小型的 Express 和 Fastify 应用上运行这两个断言，证明它们能发现 spec 里缺失的路由和漏掉的角色检查。

查询预算（BE-008，`assertQueryBudget`）接受任何每发出一条 SQL 语句就加一的 `{ count }`：

- `countingPool()`：一个统计其所有客户端发出的语句的 pg Pool，所以 `pool.query`、`pool.connect()` 上的事务，以及传入这个 pool 的库（Kysely 的 `PostgresDialect`、Drizzle 的 node-postgres 驱动）都会被计数。（Kysely 不经过 `pool.query` 发送任何查询，所以只统计 `pool.query` 的计数器一条都统计不到。）
- `kyselyQueryCounter()`：用于使用自己 pool 或 dialect 的 Kysely（PGlite、其他驱动）。可以把它的 `log` 传给构造函数；如果实例是项目自己创建的（比如测试拿不到内部的 `createDatabase(dialect)`），就在副本上计数：`db.withPlugin(plugin)`。
- `prismaQueryCounter(prisma)`：统计 Prisma 发出的 SQL 语句，而不是模型调用，所以 `include` 额外产生的查询也会被计数；客户端要用 `log: [{ emit: "event", level: "query" }]` 创建。如果项目自己的工厂函数没有设置它，就在测试里用同一个 adapter 创建客户端，再加上 `log`。

`test/counters.test.ts` 在 Postgres 上证明每个计数器都能让 N+1 的列表查询失败、让查询次数固定的写法通过。在两个真实代码库上试过：agentsmith 的 `findUsage30d`（Kysely 跑在 PGlite 上，通过 plugin 计数）不管 1 行还是 10 行都只发 1 条查询；Soroban 的 `listPublished`（Prisma）只发 1 条，而它的 `releaseStalePublishing` 在 1 行时发 3 条语句、10 行时发 12 条，因为每个被释放的 job 都单独调用一次 `pg_notify`。模板自己用的 Prisma 客户端每次编译前由 `test/prisma/schema.prisma` 生成（`npm run generate`）。

tree-sitter 会把 Kysely 带类型参数的标签模板解析成比较运算（`sql < string > \`…\``），所以 BE-002 的拼接分支要求必须有 `+`：带类型的模板不是拼接。

## 支持边界

规则检查什么、不检查什么。**支持**指有规则、有证明规则有效的用例，Node 部分还在真实代码上跑过。**部分支持**指静态规则适用，但其他部分不一定。除此之外的都没有检查，项目不应该把"没有报问题"当成"通过"。

### 技术栈

| 技术栈 | Web | 数据库 | 正确实现和契约 helper |
|---|---|---|---|
| Go | Gin | pgx | 支持 |
| Python | FastAPI | SQLAlchemy（async）+ asyncpg | 支持 |
| JVM | Spring Boot web | JDBC（Java；Kotlin 有风格规则） | 支持 |
| TypeScript | NestJS | pg、Kysely | 支持 |
| TypeScript | Express 5、Fastify | "Node 库"一节里的任何库 | 部分支持：静态规则，以及通过 `routesOfExpress` / `collectFastifyRoutes` 实现的路由和角色覆盖检查（BE-017、BE-019） |
| TypeScript | Express 4 | | 部分支持：同 Express 5，但路由读取没有在 Express 4 上测试过 |
| TypeScript | Koa、Hono、tRPC | | 部分支持：只有静态规则，需要在 `layers.handlers` 里列出 handler 文件；没有路由读取 |

所有技术栈的数据库都是 Postgres：BE-006 用的 squawk 只能解析 Postgres，契约测试也跑在 Postgres 上。MySQL 项目能用 BE-001、BE-002 和 BE-007，但没有 BE-006。

### Node：每条规则看不到的地方

| 规则 | 不检查的情况 |
|---|---|
| 全部 | 纯 JavaScript（`.js`、`.mjs`、`.cjs`）和 `.tsx`：ast-grep 规则只读 `.ts` 文件。（check-sql 会读取 `.js` 迁移里的 SQL。） |
| BE-001 | `require()` 和 `import()`；handler → 数据库之外的分层关系；默认 glob 之外的 handler 文件，除非在 `layers.handlers` 里列出 |
| BE-002 | 先拼进一个变量、之后再传入的 SQL（`const q = \`…${x}\`; pool.query(q)`）；TypeORM 的 `select`、`orderBy`、`addSelect`；对 MongoDB 等非 SQL 存储的注入 |
| BE-003 | undici 的 `request`、`http.request`/`https.request`、ky；以变量形式传入的配置；在别处创建的客户端上的调用（`client.get(url)`），超时由客户端决定 |
| BE-004 | 名字不叫 `logger`、`log`、`console` 的 logger；放在不像密钥的字段名下的密钥 |
| BE-005 | 把整个错误对象发出去（`res.json(err)`、`reply.send(err)`）；handler 文件之外的响应 |
| BE-006 | MySQL；`lock_timeout` 只在声明式的 `function up` 里检查（`export const up = …`、类方法、对象方法都不检查：TypeORM 的迁移如果在 SQL 里设置了它，会通过 squawk 检查到，Sequelize 的不检查）；没有迁移文件的 schema 变更（`prisma db push`、`drizzle-kit push`） |
| BE-007 | 文件名不以版本号开头的迁移（`V3__`、`0012_`、时间戳），以及 init 没有找到的目录：在 `project.json` 的 `migrations` 里列出 |
| BE-008 | 查询预算有 pg、Kysely 和 Prisma 的计数器；还没有 TypeORM、Knex、基于其他驱动的 Drizzle、Sequelize、MikroORM 的。通过 `countingPool` 计数的库，必须把这个 pool 传给它 |
| BE-008～025 | helper 的数据准备是示例领域（订单、区域、付款），项目需要自己改写。断言部分只走 HTTP，不依赖框架 |

在两个 Node 代码库上跑过：agentsmith（NestJS、pg、Kysely）和 Soroban（NestJS、Prisma、axios）。校准之后剩下的问题都是真问题。

## 暂时调低规则级别

项目不必一开始就打开所有规则。成本最高的是 BE-008 到 BE-025 背后的契约测试：spec lint 会为 spec 里的每一项承诺要求一个测试，而这些测试需要数据库。`rules/levels.json` 用来设置每条规则在本项目中的级别：

```json
{
  "BE-016": { "level": "warn", "reason": "Lists stay internal until the public API ships." },
  "BE-024": { "level": "off", "reason": "One admin, no concurrent tree writes yet.", "until": "2027-03-31" }
}
```

- `error`（没列出的规则默认是这个）：检查结果会导致失败。
- `warn`：检查结果照样报出，前面带 `warning:`，但不导致失败。
- `off`：不检查这条规则。spec lint 不再要求为它写测试，于是 `make test-db` 也不会跑这些测试：开关正好放在成本产生的地方。

低于 `error` 的级别都必须写 `reason`。`until`（YYYY-MM-DD）可选；过了这个日期，规则恢复为 `error`，检查结果会提示级别已过期，这样"暂时关闭"不会悄悄变成"永久关闭"。这个文件和 `rules/` 下的其他文件一样受保护：agent 不能为了让 gate 通过而调低规则。[ENFORCEMENT.zh-CN.md](ENFORCEMENT.zh-CN.md) 会显示每条规则在本项目中的级别。

`style level` 用来查看和修改这个文件，人不用手动编辑 JSON：

```bash
style level                                      # the rules turned down, with reason and date
style level --all                                # every rule
style level BE-016 BE-024 warn --reason="…" --for=90d
style level 'BE-02*' off --reason="…" --until=2027-03-31
style level BE-016 error                         # back to the default: the entry goes
style level --baseline                           # from today's findings: each failing rule listed at error
```

`--baseline` 像 init 那样重新生成这个文件：运行检查，把每条不通过的规则以 `error` 级别列出，附问题数，不带日期；删掉其他所有条目，并列出替换了哪些。它不调低任何规则：调低列出的规则是项目自己的决定，并且需要写真正的 `--reason`（问题数不算理由）。规则通过之后，`style upgrade` 会删掉它对应的条目。用通配符可以一次选中多条规则。`warn` 和 `off` 需要理由（已有理由的条目会保留原来的理由）；`--for=<n>d` 表示从今天起算的天数。agent 带参数运行 `style level` 时，protect hook 会拒绝，和拒绝直接编辑这个文件一样。

模板自己的每一项检查都会读取这些级别：spec lint、定时任务检查、迁移校验和锁、ast-grep 规则（`check-sg.mjs`）以及 squawk（`check-sql.mjs`）。ast-grep 和 squawk 都不报告已锁定迁移里的问题：它们是已经应用的历史，BE-007 禁止修改，所以这些问题无法修复；要做的是下一个迁移不再犯。每个迁移目录都有自己的锁文件：在项目里放在 `.style/locks/` 下，按目录路径存放；在模板里放在目录旁边，以目录名命名。`--levels=<file>` 可以指定其他文件。由原生 linter（ESLint、golangci-lint、Ruff、Checkstyle 等）执行的规则，在各自 linter 的配置里关闭。对已有项目，`init.mjs` 会根据测量结果生成这些级别。模板自己的 `make verify` 不受级别影响（`--all-rules`），并用一个反面用例证明开关有效：`off` 的规则不再报出，`warn` 的规则报出但不失败，过期的级别恢复为 `error`，没写理由的降级会被拒绝。

## 当 gate 反复失败时

面对一个失败的 gate，如果放任不管，agent 要么不停地改，每次改动都比上一次大，要么降低标准直到 gate 通过。这两种情况都有限制。

**重试**通过 `tooling/scripts/gate.mjs` 进行（`make gate-check`、`gate-verify`、`gate-test-db`），上限在 [`gate-policy.json`](gate-policy.json) 中：

| 结果 | 何时 | 退出码 | agent 应当 |
|---|---|---|---|
| `PASS` | gate 通过 | 0 | 完成；计数清零 |
| `FAIL` | 代码问题 | 1 | 修复报告指出的问题后再运行 |
| `INFRA` | Docker、数据库或网络出错（`infraPatterns`） | 3 | 修复环境；不改代码；不计入尝试次数 |
| `STOP` | 连续 `maxAttempts` 次失败、连续 `sameErrorLimit` 次相同失败（上一次修改没有任何效果），或 `maxInfraRetries` 次环境失败 | 4 | 停下来，把 `.gates/escalation.md` 交给人处理 |

失败的签名由它的规则编号及其指向的位置组成，不含耗时和计数，所以同一个问题在每次运行中看起来都一样。只有上次运行之后有过改动（提交、已跟踪文件的内容、未跟踪的文件），失败才算一次尝试：工作区没变时得到的相同问题只报告、不计数，所以 agent 为了重新看输出再跑一遍 gate，不会让它停下。没有 git 时，每次失败都计数。停止的 gate 会一直保持停止，直到有人运行 `node tooling/scripts/gate.mjs <gate> --reset`。每次运行都会追加到 `.gates/log.jsonl`。`tooling/scripts/gate.test.mjs` 测试以上全部行为（`make test-gate`）。

**降低标准**会被拒绝。[`protected.json`](protected.json) 列出定义"通过"的文件：这些规则、lint 配置、ast-grep 规则、反面用例、契约测试 helper、脚本以及迁移锁。

- 在 Claude Code 会话中，`.claude/settings.json` 里的 PreToolUse hook（`tooling/scripts/protect-hook.mjs`）阻止对它们的修改，包括提到其中某个文件并进行写入的 shell 命令。以 `STYLE_RULE_CHANGE=1` 启动的会话可以修改它们；agent 无法为自己设置这个变量。
- 在 pull request 中，`CODEOWNERS`（由 `protected.json` 生成）要求规则负责人评审，`make check-protected` 列出改动了什么。

工具版本不对也算 `INFRA`。如果把它报成代码失败（比如用较旧 Go 构建的 golangci-lint 让 `make check` 失败），agent 最容易想到的错误"修法"就是把 `go.mod` 降级以匹配工具。

hook 的 shell 检查是启发式的，其他 agent 也不运行 Claude Code hook，所以 CODEOWNERS 配合分支保护才是无法绕过的部分。

## 每条规则存在的原因

- **STY-001.** 格式永远不需要讨论。几乎没有选项的格式化工具意味着两个 agent（或两个人）会产出完全相同的字节。
- **STY-002.** 有序的 import 让 diff 保持小巧。通配符 import 会隐藏名字的来源。
- **STY-003.** 每种语言一套命名方案，即其生态系统使用的那套。
- **STY-004.** 被 lint 错误卡住的 agent 会走最短的路：加一个抑制注释。要求写明规则和理由，就让这件事变成一个可见、可评审的决定。这条规则保护所有其他规则。
- **STY-005.** 被吞掉的错误会把一次失败变成之后的错误数据。要么处理它，要么附上上下文包装它，要么返回它。
- **STY-006.** print 的输出没有级别、没有字段，也没有请求上下文。
- **STY-007.** 在一个地方读取的配置可以在启动时校验，并在一个文件中列全。散落在代码各处的环境变量读取做不到。
- **STY-008.** 超过约 10 个分支，函数就很难被完整测试。拆分它。
- **STY-009.** `any` 会关掉类型检查器对它所触及的一切的检查。
- **STY-010.** 没有工单的 TODO 永远不会被完成。
- **STY-011.** 打印出 `[object Object]` 的模板字符串、永远为真的条件、与布尔值比较的 promise：类型检查器已经知道这些是错的。
- **STY-012.** `a ? b : c ? d : e` 要读者在一行里重建一棵决策树。if 语句，或者每个分支一个函数，能一次说清楚。Go 和 Kotlin 没有三元表达式，所以这条规则针对 Python、TypeScript 和 Java。
- **STY-013.** `attempt * 250` 没说 250 是什么，同一个数字写两遍还会各自走样。具名常量（`RETRY_STEP_MS`）说明了它的含义，也只有一个地方要改。0、1、-1 是算术；能说明自己的数字（`time.Duration` 的倍数、枚举成员、常量自身的声明）没问题。测试和它们的 contract helper 要写出所检查的值，所以在那里关闭这条规则。Python 的 ruff 只检查比较中的数字（PLR2004）；其他技术栈检查每一处使用。
- **STY-014.** 漏掉某个 case 的 switch，在枚举增加新值的那天会悄悄什么都不做。对枚举或联合类型，每个值都要有 case（Go 的 `exhaustive`、typescript-eslint 的 `switch-exhaustiveness-check`）；其他 switch 要有 default（Checkstyle `MissingSwitchDefault`）。Kotlin 的 `when` 表达式已经由编译器检查。
- **STY-015.** `catch (Exception e)` 也会捕获你没预料到的 bug，然后把它当成你预料到的那种错误处理掉。捕获调用实际抛出的类型。Python 的 BLE001 放过重新抛出的处理器；Checkstyle `IllegalCatch` 和 detekt `TooGenericExceptionCaught` 会标记每一个宽泛的 catch。Go 返回错误，TypeScript 无法给 catch 加类型，所以这条规则针对 Python、Java 和 Kotlin。

## 修改规则

1. 编辑 lint 配置或 ast-grep 规则，以及 `rules.json`。
2. 在该语言的 `fixtures/violations/` 中添加或更新一行带标记的代码（在上一行写 `// expect: ID`、`# expect: ID` 或 `-- expect: ID`）。如果你因为规则报告了正确代码而收窄它，把那段代码也加进去，标记为 `expect-clean: ID`：误报再次出现时 verify 就会失败。
3. 运行 `make enforcement` 重新生成 [ENFORCEMENT.md](ENFORCEMENT.zh-CN.md)。
4. 运行 `make verify`。以下情况它会失败：某条已映射的规则没有反面用例、某个标记没有触发、某个 `expect-clean` 标记触发了、某条开启的 TypeScript lint 规则没有编号、ENFORCEMENT.md 已过期，或正确实现有任何报告。

下面是修改规则时最容易出错的地方。

### 匹配

- **永远匹配不到的模式会静默失败。** ast-grep 把 Go 模式 `os.Getenv($A)` 解析为类型转换；规则改为匹配 `call_expression` 节点和被调用者的文本。每条规则都需要一个必须失败的反面用例。
- **匹配要窄。** TODO 规则匹配以 `TODO` 开头的注释，而不是任何提到它的注释。
- **正确实现被报告、而代码确实正确时，修规则。** BE-002 要求拼接中有变量或函数调用，所以分在两行的两个常量（`"INSERT …" + " ON CONFLICT …"`）能通过。报告正确时（STY-008 报告过长的函数），修代码。
- **常量 SQL 片段不是注入。** 命名常量是 SQL 片段，可以拼接：UPPER_CASE，Go 里则是以 `SQL` 结尾的 const（Go 的名字从不全大写）。其他任何变量、字段或调用都不行（BE-002）。Python 的检查用 ast-grep 规则，而不是 Ruff 的 S608：S608 会报出所有拼接，分不清常量和输入。
- **tree-sitter 可能误读某种写法。** 它把 Kysely 带类型参数的标签模板（`` sql<string>`…` ``）解析成比较运算，所以 BE-002 的拼接分支要求必须有 `+`。
- **分层规则放过接线代码。** 测试和 `main` 会把所有层组装起来，所以 BE-001 的 depguard 规则排除测试文件（`!$test`）。
- **风格规则适配框架。** Nest 的装饰器工厂是 PascalCase 常量，它的模块是加了装饰器的空类，未使用的回调参数是 `_`；STY-003 和 `no-extraneous-class` 都允许这三者，反面用例仍违反 STY-003。
- **一条规则不能推荐另一条规则禁止的写法。** Ruff 的 `SIM105` 建议使用 `contextlib.suppress(Exception)`，它和 `try/except/pass` 一样吞掉错误，却躲过了 `S110`。`SIM105` 已关闭，并由一条 ast-grep 规则抓 `suppress(Exception)`。
- **有些规则需要类型信息。** detekt 的 `ForbiddenMethodCall` 只有在类型解析下才能看到 `println`，所以 Kotlin 中的 STY-006 是一条纯语法的 ast-grep 规则。

### 逃生口和抑制注释

- **逃生口也需要测试。** 正确实现中有一个 Java 方法上带理由的抑制（`// STY-004:`，位于方法的 `modifiers` 内部），所以 verify 既证明规则有效，也证明逃生口有效。Kotlin 规则结构相同，但正确实现中还没有抑制。
- **抑制注释作用于紧随其后的东西。** 让抑制注释、它的理由和它的声明待在一起：插在它们之间的声明会接走这个抑制。
- **优先用类型而不是抑制注释。** 用局部 record 代替 `Object[][]`，就不需要 unchecked 强制转换，也就不需要抑制注释。

### 工具和它们的输出

- **linter 版本是规则集的一部分。** golangci-lint v1 拒绝 v2 配置。所有工具版本都固定在 [`toolchain.json`](toolchain.json) 中；类型检查器也像任何 linter 一样固定版本：新版 TypeScript 可能在代码不变的情况下改变"干净"的含义。
- **linter 按行去重。** golangci-lint 默认每行只显示一条报告，所以格式化工具的报告可能掩盖 lint 报告；`uniq-by-line: false` 可关闭这一行为。
- **构建工具可能在检查完所有东西之前就停下。** Spotless 在 Java 反面用例上停下，不再运行 Kotlin 检查；verify 会给 Gradle 传 `--continue`。
- **Gradle 的 `-q` 会隐藏测试失败。** JVM 运行读取 JUnit XML 报告，而不是控制台输出。
- **Checkstyle 的 `${config_loc}` 不是配置文件所在的位置。** Gradle 把它设为 `config/checkstyle/`；`configDirectory` 指向 `config/`，ImportControl 才能找到它的文件。
- **各工具的行号不一致。** squawk 的 JSON 行号从 0 开始，ruff 和 ast-grep 的（加 1 之后）从 1 开始；格式化工具的报告指向一个 hunk 的起始位置。verify 会把它们统一；新工具也需要同样处理。
- **即使没有失败，测试运行器的输出中也会包含规则编号。** pytest 会打印失败的源代码行，而源代码中提到了 `BE-008`。verify 匹配的是断言行本身（`E AssertionError: BE-008:`、Go 的 `_test.go:N: BE-008:` 行、JUnit 的 `<failure message=…BE-008:`）。
- **绝不要对反面用例运行格式化工具。** `fixtures/unformatted` 和 import 顺序的反面用例是故意写错的；`golangci-lint fmt ./...` 或 `ruff format fixtures` 会"修好"它们，STY-001/STY-002 就不再触发。请通过 `make fmt` 格式化，它格式化代码和测试，从不碰反面用例。
- **先构建，再列出。** 在编译步骤之后再列出编译后的测试，并把空列表当作错误：不带文件的 `node --test` 会搜索整个目录并运行 `.ts` 源文件，这些文件会在装饰器上失败。
- **快速的 TypeScript 加载器可能会破坏框架。** tsx 和 Node 的类型剥离不会生成装饰器元数据，而 Nest 的依赖注入需要它。TypeScript 测试用 tsc 编译（`tsconfig.test.json`）。
- **挂载测试要读的东西。** Gradle 容器挂载整个仓库，以 `stacks/jvm/` 作为工作目录，因为 Java 测试要读 `contracts/api/openapi.yaml`。
- **virtualenv 经不起移动。** 移动 Python 项目之后，重建 `.venv`（`rm -rf .venv && uv sync`）；其中的脚本仍指向旧的解释器路径，`uv run` 会以退出码 126 失败。

### 反面用例和测试 helper

- **一个反面用例恰好违反一条规则。** Python、TS 和 Java 中的 helper 在第一个失败的断言处停止，所以违反两条规则的反面用例只能证明第一条。BE-011 的先查后插反面用例会比较指纹，所以只有它的竞争问题会失败，而不是 BE-012。
- **在断言遇到第一个失败就停止的地方，每项检查一个反面用例。** Go 的 `t.Errorf` 在一次运行中报告所有出错的检查；pytest、`node:test` 和 JUnit 在第一个失败处停止。给后面的每项检查一个单独的变体，其中它之前的一切都是正确的。
- **要读一读反面用例为什么失败，而不只是看它失败了。** 反面用例可能因为与规则无关的原因失败，比如"没有默认值"的反面用例用 400 拒绝了自己巨大的默认值。
- **测试反面用例的测试装置。** 每个区域反面用例都是一个可配置的 handler，关掉其中一项检查。同一个 handler 开启所有检查也会运行，并且必须通过；否则一个坏掉的装置会让每个变体都"失败"，从而什么都证明不了。
- **反面用例恢复共享状态。** 每个改动区域树的反面用例都会在结束时重置它，无论通过还是失败，这样下一个技术栈的正确实现测试不会因为与它们无关的原因失败。
- **顺序执行的测试无法证明并发规则。** 只有同时发出重试（一个起跑屏障，然后发出所有请求）才能暴露先查后插。反面用例中的停顿让竞争必然发生而不只是可能发生，所以这个证明不会时好时坏。
- **竞争测试需要真实存在的时间窗口。** 在本地数据库上的两个请求在一毫秒内就完成了，所以缺少锁也可能侥幸通过。反面用例扩大了检查和写入之间的窗口，而开着锁的同样窗口必须通过。
- **路由清单必须能看到嵌套的路由器。** FastAPI 把通过 `include_router` 引入的路由器作为私有包装保存在 `app.routes` 中；`served_routes()` 会遍历这些包装。如果升级改变了它们，它就什么都找不到，覆盖检查会明确失败，这是安全的出错方式。
- **规则也检查模板自己的测试。** 路由覆盖测试漏掉的 controller 会表现为 BE-017（"在 spec 中但没有路由提供服务"）。

### 数据库和并发

- **并发请求需要各自的会话。** SQLAlchemy 禁止在并发请求间共享一个 `AsyncSession`；会话是每个请求一个（`app/dependencies.py`）。
- **共享数据库的测试不并行运行。** `node --test` 在并行进程中运行各个文件，`go test ./...` 并行运行各个包；运行器使用 `--test-concurrency=1` 和 `-p 1`。
- **`ON CONFLICT` 指明的是唯一索引。** 改变键的唯一列，就改变了所有依赖它的插入语句，正确实现和反面用例都一样；仍用旧列清单的插入会在运行时失败，而不是在编译时。
- **advisory lock 在同一会话内可重入。** 从同一个连接池问"我能拿到锁吗？"的泄漏检查，可能拿回泄漏的那个会话而通过。检查统计 `pg_locks` 中的持有者，那里能看到所有会话。
- **会话锁需要固定的连接。** 加锁、工作和解锁在同一个连接上运行（`db.Conn`、`pool.connect()`、绑定连接的会话、`SingleConnectionDataSource`）。在连接池上，解锁可能落到另一个连接上，静默失败，把锁留在那里。
- **数据库容器真正就绪的时间比它声称的晚。** 首次启动时，Postgres 镜像会在一个只有 socket 的临时服务器上运行 initdb，而 `pg_isready` 对它也能通过。`tooling/scripts/db.sh` 通过 TCP 检查，只有真正的服务器才提供 TCP 服务。
- **按版本顺序应用迁移。** 普通的 glob 会把 `V10` 排在 `V2` 之前。`tooling/scripts/db.sh` 用 `sort -V` 排序；任何执行这些文件的运行器都必须这样做。
- **驱动会在类型上撒谎。** 在 Node 中，`pg` 把 Postgres 的 `bigint` 作为字符串返回；TS repository 在边界处进行转换。

### 请求和响应

- **在 Spring 中显式命名请求参数。** Spring 按字节码中的参数名绑定未命名的 `@RequestParam`/`@PathVariable` 参数，而只有 `-parameters` 才会保留参数名。正确实现显式命名参数，构建也会传 `-parameters`。
- **状态码会撞车。** FastAPI 对无效请求体返回 422，与 BE-012 对复用键使用的状态码相同。helper 只在复用键的请求上期望 422，而该请求的请求体是有效的；客户端仍可以通过错误响应体区分它们。Spring 7 把 422 叫作 `HttpStatus.UNPROCESSABLE_CONTENT`。
- **"缺省"需要自己的值。** 用 `-1` 这样的哨兵值表示"没有深度过滤"，会让 `depth=-1` 被当作"无过滤"放行。在解析请求的地方区分缺省和无效（或使用可空类型），并测试无效值。
- **游标属于它的排序。** keyset 游标是按该排序方向的最后一行的排序键。让它不透明，并把它绑定到签发它的排序：裸 id 或 code 会诱使客户端自己构造游标，而在另一种排序下复用游标会重复或跳过行。
- **参数化不等于字面匹配。** 绑定参数能阻止 SQL 注入，但不能阻止模式注入：在 LIKE、ILIKE、SIMILAR TO 或正则表达式中，绑定的值仍是一个模式。用纯子串函数匹配用户文本，或转义模式中的元字符，并用 `_` 和 `%` 测试。

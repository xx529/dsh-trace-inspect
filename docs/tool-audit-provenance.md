# 工具审计的注入范围：按注册来源判定（provenance）

版本：dsh-trace-inspect 0.12.23（0.12.17 初版，0.12.20 修正 MCP 协议工具分类，0.12.23 适配 DSH 0.3.0-rc.3）· 宿主：DSH 0.3.0-rc.3 / 0.2.2-rc.3 · 2026-12-19

## 为什么改

0.12.16 用工具名前缀白名单（`mcp__` + `commander_`）决定审计范围，只修好了当时那个插件：下一个插件（`acme_*` / `univer_*` / `figma_*` / 任意新名字）注册的工具仍会被漏掉；而且前缀白名单无法表达「宿主原生工具不能碰」这条更根本的边界。

工具审计的原则应当是**按注册来源**：

- 默认审计**所有插件注册的工具**，不关心它叫什么。
- **宿主 / Agent preset 的 DSH 原生工具永不注入**。
- `prefixes` 只作为显式干预（强制纳入 / 强制排除）保留，不再是主开关。

## 判定模型

宿主 `tools` 服务本身没有 owner/provenance 字段：DSH 0.2.x 注册表每项是 `{ definition, when }`；DSH 0.3.0 起每项是 `definition`，层表新增 included registry 与 `restrictions`，同时移除了 `when` 与 `definitions()/view()/schemas()/resolve()/executable()`。因此来源只能在注册发生的**同步窗口**里旁路观测。本插件组合三路信号：

### 1. Cordis `internal/get` 访问栈（首选）

`ctx.tools.register(...)` 求值前必然先读 `ctx.tools`；Cordis 的代理 `get` trap 会先创建一个 Error（`internal/get` 事件），它的第一帧就是**真正发起注册的插件**。这路信号在别的插件包装了 `tools.register`（例如 `dsh-context` 的归属补丁）时仍然指向真实调用方，因为包装函数是在属性读取之后才被调用的。

监听器只记录非自身 fiber 的 `prop === 'tools'` 访问，在 `tools/change` 顶部取走；不做任何服务解析短路（`next()` 原样返回）。

### 2. `tools/change` 注册栈（兜底）

`tools.register()` → `ScopedLayers.effect()` → `ctx.emit('tools/change')` 是同步的，所以在监听器里 `new Error().stack` 能拿到注册栈（`Error.stackTraceLimit` 临时抬到 64，`finally` 恢复）。若插件提前缓存了 `ctx.tools` 引用、注册时没有再访问服务，`internal/get` 不会刷新，此时用注册栈兜底。

### 3. `tools.layers` 来源层

`tools.layers.global` + `tools.layers.chainLayers(agent)` + `layers.peek(agent)` 给出注册所在的层：

| 层 | 含义 | 默认 |
|---|---|---|
| `deployment` | profile bundle / 部署级插件 | 按来源 |
| `scoped` | agent 的祖先组（Agent preset 挂载点） | 按来源；未知按 native |
| `agent` | agent 自身层（per-agent MCP 服务器 / agent 插件） | 始终审计 |

层表的注册表（`tools`）不受 `tools.restrict()` 影响，来源跟踪仍按它记名；而**可见性**判断从 0.12.23 起显式应用层表里的 `restrictions` 与 included registry（见下节），所以限制不会让对账漏收回影子。

### 分类规则（`src/desc-inject/provenance.ts`）

1. 帧路径含 `/app.asar/` 或 `/node_modules/@deepseek-ai/` → **host**（`app.asar` 文件同样按 host）。
2. 包名是 `@deepseek-ai/dsh-mcp-client` → **plugin**：只有这个 MCP 客户端桥接包注册的是外部 MCP server 的工具（含部署级 MCP server），不是宿主原生工具。其他 `dsh-mcp-*` 包仍按宿主原生处理：
   - `@deepseek-ai/dsh-mcp-resources` 注册共享协议工具 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`（按调用 agent 的作用域解析 resource provider）；
   - `@deepseek-ai/dsh-mcp-manager` 只挂载 mcp-client 实例，不注册工具。

   0.12.17–0.12.19 的宽泛 `^@deepseek-ai/dsh-mcp-` 规则把 `dsh-mcp-resources` 误判成插件：审计给三个协议工具在每个 agent 层注册了带 `description` 的影子；当项目级 MCP server 在自己的 agent scope 里调用 `mcpResources.register()` 时，`registerResourceTools()` 再注册同名协议工具会撞上影子（`tool "list_mcp_resources" is already registered in this scope`），provider 被回滚，随后 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 执行报 `MCP resource server "<name>" is unavailable in this agent's scope`。
3. 其余应用帧 → **plugin**（profile 包或有 `node_modules` 的本地 link；无 `node_modules` 的本地 checkout 也按插件）。
4. 没有可用帧 → **unknown**，交给兜底。

`register` 命名的包装帧会被跳过（`REGISTER_WRAPPER`）；框架包（cordis / dsh-tools / dsh-scope / dsh-app-boot 等）与自身 `desc-inject` 帧被忽略。

两路信号用 `combineOrigins(access, registration)` 合并：**任一路判 host 即 host**，否则取 plugin，最后才 unknown。这样缓存引用或未命名拦截器最多让宿主工具「少注入」（保守），不会让宿主工具被误注入。

### 注入决策（`src/desc-inject/policy.ts`）

顺序：**MCP 协议工具硬排除**（`list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 永不注入，优先级高于 `prefixes` 与 `unknownOrigin`）→ schema 可扩展（object 根、无同名 `description`）→ `excludePrefixes` → `prefixes` → 来源（host=false / plugin=true）→ 层（agent=true）→ `unknownOrigin`（默认 `native`）。

协议工具的名字硬排除是第二道防线：即使来源观测失败落在 `unknown`、注册在 agent 自身层、或配置了 `prefixes` / `unknownOrigin: plugin`，也不会再给这三个共享工具建影子或就地装饰，因此不会阻塞 per-agent MCP resource provider 的注册。

## DSH 0.3.0-rc.3 适配（0.12.23）

0.3.0 移除了 `tools.definitions()`、`tools.view()`、`tools.schemas()`、`resolve()`、`executable()` 与 `register(tool, { when })` 的 `when` 参数。旧实现对账直接调用 `definitions()`/`view()`，在这些接口移除后无法注册影子、命令路径会报错。现在：

- **可见性从层表重算**：插件排除自己的影子后，按 Host 自身规则计算每个 Agent 可见的源定义——先合并 `layers.global` 与祖先层的注册及 `includes`（included registry 的 `getAll(agent)`，因此 `AgentToolRegistry.set(agent, names)` 的按 Agent 集合生效），再应用链上所有层的 `restrictions`（`allow`/`deny`），最后用 Agent 自身层覆盖（自身层豁免 restriction）。
- **影子跟随可见性**：只对当前 Agent 真正可见的插件工具建影子；源工具被 `AgentToolRegistry` 撤下、被 `tools.restrict()` 屏蔽、被删除或被替换时，影子同步 dispose/重建。这样条件工具不会泄漏到其他会话，也不会绕过 `tools.restrict()`。
- **`when` 门**：0.2.x 仍从层表/`view()` 读取并带给影子；0.3.0 的源定义没有 `when`，影子以单参数 `register(definition)` 注册。
- **同步时机**：`tools/change` 覆盖注册变化与 `tools.restrict()`；`AgentToolRegistry.set()` 本身不发 `tools/change`，所以 0.3.0 上还在 `session/event` 时同步该会话的 live Agent（预设切换、plan mode、会话状态变化等条件输入的常见来源）。
- **回退**：没有 `layers` 的 Host 在 0.3.0 上用 `tools.getAll(scope)`/`get(name, scope)`，在 0.2.x 上用 `definitions()/view()`；此时若名字已在 Agent 自身层，注册影子撞名后回退为就地装饰（真实 0.2.2/0.3.0 Host 都暴露层表）。
- **元数据**：`engines.dsh` 为 `"<0.4.0"`（覆盖 `0.3.0-rc.3` 与 `0.3.0`，保留原先无 DSH 下界的有效范围）；`peerDependencies.react` 为 `^18.2.0 || ^19.0.0`（0.3.0 客户端为 React 19）。

验证（2026-12-19，临时目录，未触碰本机安装或 profile）：真实 `@deepseek-ai/dsh-tools@0.3.0-rc.3` 的 `ToolsService` + `NativeToolRegistry` + `AgentToolRegistry` + `tools.restrict()` 探针 **12/12 通过**（全局工具装饰、条件工具只对目标 Agent 可见且撤下即收回、restriction 收回/恢复、per-agent 工具就地装饰、`description` 剥离、`/desc-inject status`、移除 API 确实不存在）；rc3 的 `@deepseek-ai/dsh-app-boot@0.3.0-rc.3` 的 `evaluatePluginCompatibility(package.json)` 返回兼容。rc3 与 rc4 的 `@deepseek-ai/dsh-tools` 源码、`dsh-app-boot` 兼容性实现和 upgrade-guide 索引一致，前轮对 rc4 的 P1 评估在 rc3 同样成立。

隔离 profile 实机复验（2026-12-19 统一第 2 轮，临时 Node 24.22.3 + 临时 `@deepseek-ai/dsh@0.3.0-rc.3` + 临时 DSH_HOME/profile，未触碰当前 desktop profile 或 `~/.dsh`）：已安装的 `lib/desc-inject.js` 在真实 rc3 `ToolsService` + `AgentToolRegistry` 探针下 **12/12 通过**；右侧栏「轮次轨迹」页签实际渲染当前会话轮次且无控制台错误（辅助 `dsh-better-sidebar@0.35.1`）；`/trace-inspect/api/events` 未认证 401、带 cookie 缺 `sessionId` 返回 400，`tool-audit` 路由已挂载（未绑定会话 404）。

## 激活顺序：为什么 `agents` 改为懒加载

`apply()` 只静态依赖 `tools`。如果像 0.12.16 一样把 `agents` 也写进 `inject`，Cordis 会等 `agents` 就绪才激活本插件；任何只依赖 `tools` 的插件都可能先注册工具，等本插件装上 `tools/change` 监听时已经太晚，来源只能落到 `unknown`。现在 `agents` 通过 `ctx.inject(['agents'])` 延迟解析，开关/路由在服务未就绪时按「会话不存在」降级，不影响注入对账。

实测（`dsh` headless + mock provider，两个 `--patch` 覆盖层）：把第三方 `diag-acme` 插件放在后一个覆盖层、只依赖 `tools`，修复前它的 `acme_widget_create` 是 unknown（默认 native，不注入）；改为 lazy agents 后，该插件工具的请求 schema 出现 `description`，工具本体只收到 `{"title":"E2E"}`（注入参数已剥离），宿主 `read`/`edit`/`bash` 的 schema 不变。证据：`.verify/e2e-order3.log`、`.verify/mock-requests.jsonl`、`.verify/diag-acme-args.json`。

## 配置

```yaml
- id: trace-inspect-desc
  name: dsh-trace-inspect/desc-inject
  config:
    enabledByDefault: false      # 新建会话默认开关
    prefixes: []                 # 强制纳入（可覆盖宿主原生判定）
    excludePrefixes: []          # 强制排除，优先于 prefixes
    unknownOrigin: native        # 拿不到来源时按 native（默认）或 plugin
```

已有配置 `prefixes: ['mcp__', 'commander_']` 不再限制范围，只是多余的显式纳入；默认行为已经是「所有插件工具」。

## 兜底策略与失效边界

1. **注册早于本插件加载的工具 = unknown**：本插件只能从自己 `apply`（或 `tools/change` 监听装上）之后开始观测。默认 `unknownOrigin: native`（不注入），保证「宿主原生工具永不注入」；需要审计这类早期工具时显式配 `prefixes` 或 `unknownOrigin: plugin`。
   - 实机（headless / desktop 组合）：宿主工具由 Agent preset 在 agent 创建时挂载，发生在本插件加载之后，因此都能捕获；`mcp-manager` 的连接也是异步完成，工具注册晚于本插件。
   - 同层/后续插入但只依赖 `tools` 的插件：通过「只静态依赖 `tools` + 懒加载 `agents`」把本插件的监听尽量提前，已用真实 headless 端到端覆盖（见上节）。真正排在本插件 bundle 行之前、且先于 tools 服务就绪的插件仍可能落到 unknown。
2. **`unknownOrigin: plugin` 会连早期宿主工具一起审计**（探针 D4），这是用户显式选择的取舍。
3. **缓存 `ctx.tools` 引用 + 未命名包装帧**：`internal/get` 不刷新，注册栈里的包装帧可能不是 `register` 命名；`combineOrigins` 的 host-wins 规则会把这种注册按宿主处理（宁可漏，不可错）。已知包装器（dsh-context 的 `l`）在实测中由 `internal/get` 正常覆盖。
4. **旧 Host 没有 `internal/get` / `tools.layers`**：分别退回注册栈 / 公开可见集（0.2.x 用 `definitions()`，0.3.0 用 `getAll()`/`get()`）；没有层表时无法看穿自己的影子，可见性降级为尽力而为，撞到 Agent 自身层注册时回退就地装饰。真实 0.2.2/0.3.0 Host 都暴露层表。
5. **注册后才施加的 `tools.restrict()`**：0.12.23 起对账会按层表重算“没有影子时该 Agent 能看到什么”，源工具被 restriction 屏蔽后对应影子会被收回；撤销 restriction 后在下一次 `tools/change`/`session/event` 重新注入（0.2.x 与 0.3.0 同一套计算）。
6. **`description` 同名参数**：任何工具只要自身已有 `description` 属性就跳过（`bash` 等）。

## 证据

真实注册表探针（`.verify/commander-audit/provenance-probe.mjs`）：App 内置 DSH 0.2.2-rc.3 的 `ToolsService` + 真实 `dsh-commander` 工具 + 模拟宿主包（`/tmp/dsh-app/.../@deepseek-ai/dsh-tool-sim`）、MCP 桥（`dsh-mcp-client`）、第三方插件（`.verify/commander-audit/third-party-plugin.mjs`，`acme_widget_*`）、`tools.register` 拦截器、preset 祖先 scope。

```
# 修复前（0.12.16 的 lib 作为对照）
$ DESC_INJECT_LIB=$PWD/desc-inject.before-0.12.16.js node provenance-probe.mjs
FAIL B1/B2 第三方 acme_widget_* 未注入
FAIL C1   per-agent 插件工具未注入
FAIL D3/D4 unknownOrigin 配置无效
FAIL G2   拦截器下的插件工具未注入
FAIL F4   后续 tools/change 掉装饰
SUMMARY {"total":23,"failed":7}

# 修复后
$ node provenance-probe.mjs
PASS A1/A2 Host 全局 / preset 工具未注入
PASS A3    commander 工具注入
PASS B1/B2 第三方插件工具（非 mcp__/commander_）自动注入
PASS B3    MCP 桥工具注入
PASS B5    后注册的 Host 工具不注入
PASS C1    per-agent 插件工具注入
PASS D1/D2 早于插件注册的工具默认不注入
PASS D3/D4 unknownOrigin=plugin 的取舍
PASS E1    prefixes 强制纳入 preset 原生工具
PASS E2/E3 excludePrefixes 优先 + 其他插件工具不受影响
PASS G1/G2 register 拦截器不掩盖来源
PASS F1–F5 commander 可调用 / 参数剥离 / when 保留 / tools/change 稳定 / 非指挥官会话不暴露
SUMMARY {"total":23,"failed":0}
```

源码测试：`tests/desc-inject-provenance.spec.ts` 12 例、`tests/desc-inject.spec.ts` 16 例（schema + policy + state）、`tests/desc-inject-plugin.spec.ts` 23 例（harness 补齐 `tools.layers` 与 provenance 模拟，含 unknown 兜底、include/exclude）。全量 **688 例 / 26 文件**通过；`pnpm typecheck` 0；`pnpm build` 通过。

## 影响面

- 所有已安装插件的模型工具默认纳入审计（不再需要为每个插件加前缀）；MCP 与 dsh-commander 行为不回退。
- 宿主 / preset 原生工具（bash、read、edit、todo、subagent、team_task_*、cordis_inspect_* 等）始终不注入。
- 工具审计仍然默认关闭、按会话生效；per-agent MCP 服务器与中途新增工具继续在 `tools/change` 时同步生效。

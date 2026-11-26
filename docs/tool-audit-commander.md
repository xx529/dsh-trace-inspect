# 工具审计为何对 dsh-commander 失效（排查与修复记录）

> **2026-11-26 后续**：注入范围已改为按注册来源判定，前缀白名单不再是主路径；本文保留 0.12.16 的排查与即时修复记录，新的模型与失效边界见 [`tool-audit-provenance.md`](./tool-audit-provenance.md)。

日期：2026-11-26 · 版本：dsh-trace-inspect 0.12.16（修复前 0.12.15）· 宿主：DSH 0.2.2-rc.3

## 结论速览

失效**不在 dsh-commander**：它的工具是标准的 `defineTool` 定义，schema 会编译成
`{ type: 'object', properties, required }`，全局注册 + `when` 限定在指挥官会话，`execute`
里另有 `ensureCommanderScope` 兜底。问题全在 dsh-trace-inspect `desc-inject` 子插件：

| # | 根因 | 表现 |
|---|---|---|
| R1 | 默认注入族只有 `mcp__*`（`DEFAULT_PREFIXES`） | 9 个 `commander_*` 工具连 `injectable()` 第一步都不通过，模型 schema 没有 `description`；开关却显示已开启 |
| R2 | `reconcile` 不认得自己注册的影子 | `definitions(agent)` 会把 agent 级影子一起返回，下一次 `tools/change` 把它当“已装饰的源”而 dispose，再下一次又重装——每两次工具变化丢一次装饰（MCP 同样受影响） |
| R3 | scoped 影子复制定义时不带 `when` | `definitions()` 不暴露注册时的 `when`；影子替换全局注册后门消失。只加前缀的话，任何开了审计的会话都会把 commander 工具放进工具列表 |

修复只改 dsh-trace-inspect 一侧：默认族加 `commander_`，`reconcile` 按“影子/源对象身份”
识别自己的影子并保留，同时从 `tools.view(agent).registrations` 取回 `when` 原样传给影子。
dsh-commander 无需改动。

## 注入链路与断点

`src/desc-inject/index.ts`：

1. `agent/created` → `reconcile(agent)`；`tools/change` → 对所有 live agent 重新对账。
2. `ctx.tools.definitions()` 取部署级定义，`ctx.tools.definitions(agent)` 取该 agent 可见定义。
3. `injectable(name, parameters, prefixes)`：名字命中族 → `parameters` 是 object 根 →
   没有同名 `description` 属性。
4. 部署级定义 → 在 `agent.ctx.tools.register()` 注册一个 scoped 影子；定义里追加
   `description: {type:'string'}` 并加入 `required`，`execute` 先 `stripInjected(args)` 再委托。
5. agent 作用域定义（每 agent MCP）→ 无法同名再注册，改为就地改写 `definition.parameters/execute`，
   关闭时还原。
6. 模型看到的是 `definitions()/schemas()` 里那个被装饰过的定义；会话日志
   `tool/call.arguments` 保留 `description`，工具本体收不到。

断点 1（R1）：第 3 步对 `commander_task_create` 直接返回 false（`commander_` 不在
`['mcp__']` 里），链路一开始就结束。断点 2（R2/R3）只在前缀问题修好之后才暴露。

## 复现与证据

真实注册表探针 `.verify/commander-audit/audit-probe.mjs`：直接 import App 内置
DSH 0.2.2-rc.3 的 `@deepseek-ai/dsh-tools`（`ToolsService` + `defineTool`）与
dsh-commander 的 `createCommanderTools()` 和真实 store（内存 storage domain），
再用 `apply()` 挂载本插件的 `lib/desc-inject.js`，用 `tools.schemas()/resolve()/get()`
观察模型可见 schema 与调用结果。

```
# 修复前（git show HEAD:lib/desc-inject.js 作为对照）
$ DESC_INJECT_LIB=$PWD/desc-inject.before.js node audit-probe.mjs
FAIL B1  commander_task_create gets description
FAIL B5b injected description is stripped before the commander body
FAIL B6  survives a later tools/change
FAIL B6b stays decorated across a second tools/change
FAIL D1  injected while enabled
FAIL D3  turning back on re-injects and re-reads the when() gate
FAIL C1  all nine commander tools carry description
FAIL C2  description is required, original properties intact
SUMMARY {"total":23,"failed":8}

# 修复后
$ node audit-probe.mjs
PASS A1  (legacy prefixes mcp__ only) commander_task_create has no description   # 复现原报告
PASS A2  MCP tool does get description                                          # 对照：MCP 一直正常
PASS B1  commander_task_create gets description
PASS B2  commander tools admitted for the commander session
PASS B3  shadow keeps the source when() gate
PASS B3b when() gate still hides commander tools from another agent
PASS B4  commander_task_create callable through shadow  → {taskId,status:"draft",...}
PASS B5  task persisted
PASS B5b injected description is stripped before the commander body → {"title":"T","goal":"G"}
PASS B6  survives a later tools/change
PASS B7  still admitted after tools/change
PASS B6b stays decorated across a second tools/change
PASS B8  when() gate keeps commander tools out of a non-commander audited agent
PASS B9  shadow removed when the global registration disappears
PASS D1  injected while enabled
PASS D2  turning off restores the undecorated schema
PASS D3  turning back on re-injects and re-reads the when() gate
PASS C1  all nine commander tools carry description
PASS C2  description is required, original properties intact
PASS C3  a tool with its own description parameter is left alone (bash)
PASS C4  other plugin families need an explicit prefix (figma_draw)
SUMMARY {"total":23,"failed":0}
```

完整输出：`.verify/commander-audit/probe-before.log` / `probe-after.log`（探针与对照 lib 都在
`.verify/commander-audit/`，该目录被 `.git/info/exclude` 忽略）。

单元/集成测试：`tests/desc-inject-plugin.spec.ts` 的 fake registry 改为与真实服务同构
（agent 影子进入 `definitions(agent)`、`view()` 暴露 `when`），新增 4 例覆盖默认族、重复
`tools/change`、`when` 继承、源定义替换。`pnpm test` = **667 例 / 25 文件全通过**；
`pnpm typecheck` 0；`pnpm build` 通过（连续两次构建哈希一致）。

## 修改点

- `src/desc-inject/index.ts`
  - `DEFAULT_PREFIXES = ['mcp__', 'commander_']`，注释说明原因；其他族用 `prefixes` 追加。
  - `reconcile()` 重写：部署级定义按 `definitions()` 迭代；如果可见定义是“影子对象本身”，
    按 `shadow.source === 源定义` 判断保留，源被插件替换才 dispose 重建；源注册消失则删除影子。
  - `activationOf()`：可选调用 `ctx.tools.view?.(agent)?.registrations?.get(name)?.when`，
    注册影子时传给 `register(definition, { when })`；宿主没有 `view` 时退回旧行为（无门）。
  - agent 作用域定义的就地装饰逻辑保持，并识别“已装饰”对象，避免下一轮误还原。
- `src/client/desc-inject.tsx`：首屏提示文案补 commander（中英）。
- `README.md` / `CHANGELOG.md`：默认族、`prefixes` 配置、影子保留 `when` 的说明。

## 影响面

- **只影响开了工具审计的会话**；默认关闭（`enabledByDefault` 默认 false）。
- 所有 `mcp__*` 工具行为不变，另修复了“中途新增工具后旧装饰被摘掉”的既存缺陷。
- `commander_*` 9 个工具在指挥官会话获得必填 `description`；子 agent 若继承审计，注册的影子
  也带 `when`，不会出现在其 admitted 工具集里。
- 其他插件工具（如 `figma_*`、`task_gantt_*`）**不会**默认被审计；在 bundle 补丁里给
  `trace-inspect-desc` 配 `prefixes` 即可，不需要改代码。
- 残留边界（非本次引入）：如果某个全局工具先被影子装饰、之后才在运行期通过 `tools.restrict()`
  对它加限制，影子属于 agent 自己的层，限制不会收回它（`tools` API 不暴露 restriction 的读取）。
  capability/预设限制在 agent 创建前生效时正常：该工具不在 `definitions(agent)` 里，不会注册影子。

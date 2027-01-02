# dsh-trace-inspect

> DSH Web 插件：在 [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) 侧边栏注册「轮次轨迹」tab——把会话按用户轮次折叠成「输入 + 工具步骤 + 输出」摘要，**并可就地展开任一步查看完整参数（JSON 树）、工具结果（Markdown 渲染 / 原文）、图片与错误**，同时保留一键定位回对话原位（聊天视图 / 轨迹视图双支持）。
>
> 本仓库是 [Andor-Z/dsh-turn-outline](https://github.com/Andor-Z/dsh-turn-outline)（MIT）的详情增强分支：v0.4.0 起使用独立包名 `dsh-trace-inspect`，上游核心折叠与跳转逻辑保留。

[![License: MIT](https://img.shields.io/github/license/xx529/dsh-trace-inspect)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/xx529/dsh-trace-inspect)](https://github.com/xx529/dsh-trace-inspect/releases)
[![dsh-plugin](https://img.shields.io/badge/GitHub-dsh--plugin-blue)](https://github.com/topics/dsh-plugin)
[![better-sidebar](https://img.shields.io/badge/better--sidebar-%3E%3D0.17.0-6e56cf)](https://github.com/omdsh-dev/DSH-better-sidebar)
[![dsh](https://img.shields.io/badge/DSH-0.1.x_~_0.3.0--rc.3-0064ff)](https://github.com/omdsh-dev/DSH-better-sidebar)

[English](README.en.md)

## v0.9 界面重设计（当前实现）

> 按 `docs/prototype/` 的 8 帧 Figma 原型重写了侧栏与浮层；行为（折叠、并行分组、跳回对话、按需完整内容）不变。逐帧对比与实机数据见 [`docs/verification-v09.md`](docs/verification-v09.md)，对比图在 `docs/prototype/compare/`。

![v0.9 列表：原型 vs 实机](docs/prototype/compare/01-list.jpg)

![v0.9 详情：原型 vs 实机](docs/prototype/compare/03-detail-command.jpg)

- **列表**：搜索（⌘F）+ 会话概览（步数/轮数/总时长 + 与轮次头部同一套「图标 + 数字」工作簇统计）+ 三行轮次卡（`#N`/时间/时长 + mix + 徽标 + 2 行预览）。
- **步骤**：32px 时间线行（中性 icon chip + 族色字形 + 图标间 1px 竖线 + mono 工具名 + 人话描述 + ✓/✗ + 单步时延）；并行调用与普通步骤**同列不缩进**，只用琥珀色分组竖线标注归属。
- **输出**：助手消息也是 32px 单行（消息图标 + 「输出」+ 前 32 字 + 还有 N 字符 + chevron），点开就地展开完整 Markdown 全文。
- **详情**：`摘要 / 原始` 两页签（v0.10.29 起「结果 / 参数」并入摘要）；bash 命令按 `&&` / `;` 分段 + 语法高亮 + 软换行（超 12 段折叠），参数区块统一为**完整参数对象的格式化 JSON**（v0.10.18 起不再按工具族做键值表/数组 chips 特判），长命令/长值默认折叠。
- **MCP**：行内 `服务 · 工具 · 人话参数`，详情含 MCP 状态、完整参数的格式化 JSON、结果文件列表。
- **浮层**：1280×800 双栏（步骤大纲 + 宽版阅读），Esc / ↑↓ / ⌘F / ⌘C / ⌘E 全键盘可用。
- **状态**：骨架屏 / 空会话 / 错误卡 / 截断提示 / 底部常驻状态条。

> v0.10.2：步骤行 ICON 改为统一中性底色（族色只留在字形）、恢复图标间的 1px 竖线、失败行统一用告警三角——对齐原型 2-02，对比见 `docs/prototype/compare/02b-icon-rail.jpg` 与 [`docs/verification-v09.md`](docs/verification-v09.md) §16。
>
> v0.10.3：助手「输出」也改成同样的 32px 单行（前 32 字 + 还有 N 字符），点开就地展开全文，见 §17。
>
> v0.10.4：输出行的正文与工具描述严格同列（「输出」角色列使用同一 name 列宽）。
>
> v0.10.5：展开轮次里的用户「输入」也统一成同样的 32px 行（蓝色用户图标 + 前 32 字 + 还有 N 字符，点击定位回对话），见 §18。
>
> v0.10.6：`skill` 调用单独成族（青色四角星，不再是通用扳手），行详情只显示 skill 名称，见 §19。
>
> v0.10.7：命令分段的 `&&` / `;` 改到上一行行尾，每行都以命令词开头，读起来更整齐，见 §20。
>
> v0.10.8：展开轮次的输入 / 步骤 / 输出 / 详情带整体右移 14px，形成 tree 嵌套语义，见 §21。
>
> v0.10.9：折叠轮次卡头部的工具族 mix 固定包含 skill 计数（不再被按数量排序挤掉），见 §22。
>
> v0.10.10：`figma_*` 与 `todo_*` 不再显示成灰色/通用扳手——figma 用淡紫 layers、todo 用薄荷清单，统计里也各自成族，见 §23。
>
> v0.10.11：摘要页签的「输出」预览由 3 行改为 **20 行**（浮层同步），更长的才需「展开全文」，见 §24。
>
> v0.10.12：点开「输出」后的正文改为卡片式（与详情带同款 surface / 圆角 / 边框），不再裸露纯文本，见 §25。
>
> v0.10.13：修复 MCP 摘要把带转义引号的 JSON 结果误判成「1 个文件」的 bug，见 §26。
>
> v0.10.14：`skill` 图标从四角星换成「打开的书」（与 DSH 自身 skill 图标一致），见 §27。
>
> v0.10.15：展开的长参数值一次渲染完，不再有内部滚动条（滚轮交给面板 / 浮层），见 §28。
>
> v0.10.16：轮次头部的失败统计从 `✗N` 文本换成统一的警示三角 + 数字，见 §29。
>
> v0.10.19：工具图标改为「每个工作簇一个图标」——22 个内置簇各一个字形 + MCP 插头 + 非内置非 MCP 统一扳手（`figma_*` 也回退扳手），见 §30。
>
> v0.10.20：轮次头部统计条（mix / 分布条 / 图例）改用与行图标同一套簇墨色，数字与图标垂直居中，见 §31。
>
> v0.10.21：折叠卡整卡可点——点击时间行或输入预览都能展开轮次（拖选文字/卡片内按钮不受影响），见 §32。
>
> v0.10.22：折叠统计改为按「工作簇」计数（与行图标同一套字形/墨色，逐 chip 可与展开行数 1:1 对账），失败步归红色失败徽标，见 §33。
>
> v0.10.23：展开轮次时也保留簇统计条（折叠/展开同一份 1:1 台账，不再一展开就消失），见 §34。
>
> v0.10.24：头部去掉空闲的 ⋯、搜索框收进「跟随」右侧同一行（省一整行），见 §35。
>
> v0.10.25：轮次头的簇统计挪到「时长」一侧（右侧只留徽标 / N 步 / chevron），见 §36。
>
> v0.10.26：`read_image` 等带图片块的结果在详情「摘要」页直接显示图片（不再只有占位文本），见 §37。
>
> v0.10.27：轮次头统计数字与图标重新居中（chips 移出 meta 后行盒要自带 13px），见 §38。
>
> v0.10.28：展开/收起不再让列表整段跳动（滚动位用临时底部留白撑住，滚动后自动释放），见 §39。
>
> v0.10.29：详情只保留「摘要 / 原始」两页签（「结果 / 参数」并入摘要，浮层同步），见 §40。
>
> v0.10.30：移除整步放大阅读浮层；长参数值点「…」用单值查看器（弹窗 + 背景模糊）打开完整值，见 §41。
>
> v0.10.31：参数长值块重设计（实线代码卡片 + 值行即主操作 + 轻量文本按钮），见 §42。
>
> v0.10.32：长值回到 JSON 原样，去掉卡片/按钮，只留蓝色「…」点击打开单值查看器，见 §43。
>
> v0.10.33：MCP 调用恢复为统计里的粉色插头簇；失败徽标移到统计图标后面（左侧组），见 §44。
>
> v0.10.34：统计数字改为 13px SVG 文本，和图标同尺度缩放，修复 90% 缩放下的 1px 错位，见 §45。
>
> v0.10.35：图片缩略图可点击打开大图查看器（背景模糊，Esc/遮罩关闭），见 §46。
>
> v0.10.36：全局失败统计改用与行/轮次徽标相同的谓词（含普通 isError 结果），并保持「全部 = 失败 + 分布」，见 §47。
>
> v0.10.40：修复首轮自动打开的两个 E2E 缺陷——「新会话出生即写 `sandbox/mode`/`approval/policy`」不再被误判成首轮（只认 `user/message`/`turn/start`），默认开启的开关也不再显示成关闭；见 §51。
>
> v0.10.41：失败详情完整显示报错——错误块是唯一位置且不截断，失败步不再重复渲染「输出」；超长单行成功输出可「展开全文」，见 §52。
>
> v0.10.42：失败信息改为显示在「参数」之后（原输出位置），不再顶在参数上面，见 §53。
>
> v0.10.43：「展开全文 / 展开全部 N 段」移到底部居中，读到截断处即可直接展开，不用回到标题行，见 §54。
>
> v0.10.44：修掉长 Markdown 回复右侧的 18px 渐隐覆盖（消息含表格时整段正文被「毛玻璃」压暗、看着像被裁），表格仍可横向滚动，见 §55。
>
> v0.10.45：MCP 文本结果不再被误判成文件列表（`4320/tcp` 之类不再变成 `tcp` 文件），参数 JSON 长值改为自动换行，见 §56。
>
> v0.10.46：`subagent_claude_code` / `subagent_codex` 换用官方品牌图标；**上下文注入**（time-context / runtime-context / 指令 / 技能目录 / 通知 / 召回）作为一等行进入轨迹，展开按 DSH 的 form 分节渲染，见 §57。
>
> v0.10.47：注入展开体不再卡内 141px 滚动，很长的注入整段展开（折叠行给「还有 N 字符」），见 §57。
>
> v0.10.48：注入也计入上方统计——汇总行有可点击的「注入 N」chip，turn 头部 mix 用 inbox 字形计数，见 §57。
>
> v0.10.49：注入正文改用 Markdown 渲染（与「输出」/ 工具结果同一条管线，加粗/列表/表格正常显示），无 Markdown 信号的文本仍回退等宽原文，见 §57。
>
> v0.10.50：修掉注入「只看到 2 KiB」的根因——wire 投影不再把注入截到 2048 字符，并把 `form` / `sections` / 生产者字段透传到前端，分节渲染与全文在真机上生效，见 §57。
>
> v0.10.51：注入行改为「上下文 · runtime-context」的角色 + 名称结构，不再只剩被截断的标题，见 §57。
>
> v0.10.52：注入行角色词统一为英文 `context`，注入名（time-context 等）移到展开后的内容区顶部，摘要拿回整行宽度，见 §57。
>
> v0.10.53：注入行改成 `context` + 注入名两列，注入名与工具描述列左对齐，正文只在展开区出现，见 §57。
>
> v0.10.54：注入正文可在「分节 / 原文」间切换——分节按 `source.sections` 结构化展示，原文逐字显示模型收到的 `content`（含 `<system-reminder>` 包裹），见 §57。
>
> v0.10.55：MCP 图标换成官方 mark（modelcontextprotocol.io 的 M 环，原坐标系等比缩放到 13px），见 §57。
>
> v0.10.56：注入图标换成 teal（行图标 / 汇总圆点 / turn 头部 mix 同步），violet 只留给并行分组，见 §57。
>
> v0.10.57：收起状态的用户输入改为与时间列对齐（tag 固定 30px，多位数轮次也对齐），不再顶格，见 §57。
>
> v0.12.24：`cua_run_code` 与 `timeline_*` 工具簇新增专属图标——指针 + 点击射线（violet）/ 三节点时间线（amber），同为 24 网格 1.7px 圆头描边的内联 SVG，其余工具族不变，见 §58。
>
> v0.12.29：顶部「统计/筛选」栏与下方内容之间改为 `border-l3` 硬边 + 短模糊阴影，浅色 / 深色主题下都能清楚分开（此前 `border-l1` 几乎不可见）。
>
> v0.10.39：**首轮自动打开**——新对话发出第一条消息时，右侧栏自动展开并切到「轮次轨迹」；每个会话只自动打开一次（历史会话、手动关过都不再打扰，窄屏不触发）。开关在侧边卡片设置 → 轮次轨迹的齿轮里（默认开），见 §50。
>
> v0.10.38：家族筛选行按原图例校准（无下划线与胶囊；选中=文字提亮+圆点细环；名称/数字同字体同色、间距 6px），见 §49。
>
> v0.10.37：筛选与聚合合并——概览里一行图例式家族项即可点击筛选（无胶囊底，选中下划线；全部 = 失败 + 家族合计），头部筛选条与图例重复行移除，见 §48。

## 截图

仓库根目录的 `screenshots.json` 声明了以下实机截图：

- `docs/assets/turn-outline-panel.png` — 轮次轨迹折叠态的真实会话截图
- `docs/assets/v01224-trail-timeline.jpg` — 轨迹时间线与工具族图标的实机截图
- `docs/assets/v01224-trail-cua.jpg` — cua_run_code 行的实机截图
- `docs/assets/v01224-desktop-live.jpg` — 桌面端实机截图

下方「详情增强」里的 `detail-inline-expand.png` / `detail-result-markdown.png` 是设计稿，不是实机截图，未列入 `screenshots.json`。

## 样式预览

<p align="center">
  <img src="docs/assets/turn-outline-panel.png" alt="轮次轨迹 tab：会话按用户轮次折叠成「输入 → 工具步骤 → 输出」的结构化轨迹" width="420" />
</p>

> 真实会话截图（折叠态，v0.3.1 起的视觉基线）：整条会话折叠为「轮次 1-5」，每轮 = 用户输入 + 工具步骤 + 最终输出；顶部工具筛选 chips（全部 / bash / read / edit / 更多）按语义色点聚合。v0.4.0 起点击工具行**就地展开详情带**，行尾 `↗` 定位回对话原位。

## 详情增强（v0.4.0）

<p align="center">
  <img src="docs/assets/detail-inline-expand.png" alt="点击工具行就地展开详情带：参数页签 + JSON 树 + 底部完整度/seq" width="420" />
  <img src="docs/assets/detail-result-markdown.png" alt="结果页签：Markdown 渲染与原文并排对照" width="420" />
</p>

> 设计稿（左 `A-inline-expand` / 右 `A2-result-markdown`）：点击工具行**就地展开详情带**——`参数` 是可逐层折叠的 JSON 树（长字符串折叠成块、可单字段复制），`结果` 默认 Markdown 渲染、一键切「原文」，`原始` 保留 wire 原文；底部标注 `完整/已截断` 与 seq。
>
> v0.5.0 起详情带还支持：**会话授权图片缩略图**（真图，非占位）、**按需完整内容**（参数/结果被 32 KiB 上限截断时自动拉取完整版本）；长参数值在参数 JSON 里只显示片段 + `…`，点 `…` / `⤢` 打开**单值查看器**（弹窗 + 背景模糊；Esc 关闭、`⌘F` 搜索值、`⌘C` 复制完整值）。
>
> ⚠️ 这两张是**设计稿，不是实机截图**；实机截图与像素级核对待补（折叠态视觉基线见上方真实截图）。

## 概览

**适合谁**：使用 DeepSeek Harness（Web / Desktop profile）、会话很长、想快速回看某一步「当时做了什么」的用户——希望零成本、不引入 LLM 也不改动核心。

**解决什么问题**：

- **按用户轮次折叠轨迹** —— 会话被折叠成「输入 → 工具步骤 → 输出」的结构化轨迹，长会话一目了然；轮次内支持多级折叠与工具类型筛选 chips，只看你想看的部分。
- **就地展开详情（v0.4.0 新增）** —— 点击工具行**就地展开详情带**，三个页签：
  - 工具行本身是**语义摘要**：`bash <description>`、`read/write/edit <文件名>`、`mcp:playwright <tool> {…}`，每行带 13px 工作簇图标（命令/终端/作业/文件/检索/联网/计划/目标/子代理/团队/技能/会话/插件/电脑操作/时间线……，共 24 个内置簇），MCP 用插头，非内置非 MCP 统一扳手；
  - `参数`：完整工具参数（host 侧上限 32 KiB，不再是 512 字符截断）以**格式化 JSON 全量展开**展示；**长字符串折叠成「N 字符 · M 行」块**（默认折叠），展开后把 `\n` 还原为真实换行，`⤢` 可在页面中央的单值查看器里带行号、软换行、搜索与复制阅读全文；右上角「⤢ 在中央查看」或点面板空白处则打开整步宽视野查看器；
  - `结果`：工具结果文本按 **Markdown 渲染**（GFM + TeX，禁用 raw HTML / 不安全协议），可一键切「原文」；`read`/`web_fetch` 默认渲染、`bash`/`pwsh` 默认原文；`read` 的 `<path>/<type>/<content>` 信封会先解包（去掉行号与工具 footer）再渲染；图片块显示**会话授权缩略图**（`GET /trace-inspect/api/attachment`，仅当该会话确实引用过该附件才可读），加载失败回退占位 chip；失败结果显示错误名/码 + 原文；
  - `原始`：host 投影的原始参数文本（保留空白）。
  `输出`（assistant 消息）同样是 2 行预览，点击就地展开全文；
  详情带底部标注「完整/已截断」与 seq；被压缩插件替换过的结果会显示**替换后的摘要**并标注 `已被压缩替换（seq #N）`；内容被 32 KiB 上限截断时自动按需拉取**完整内容**（`POST /trace-inspect/api/tool-detail`），并可用 `⤢` / `…` 在单值查看器中打开完整值。
- **并行调用一目了然（v0.8.0 新增）** —— 同一助手步骤内并行下发的多个 tool 调用折叠成一个「∥ 并行 ×N」组（组内发丝级竖线 + 缩进），折叠态轮次表头也显示 `∥N` 组数；判定只采用事件自带的 `turn`/`step`，旧日志缺该字段、错误行与孤儿结果行都不分组。
- **首轮自动打开（v0.10.39 新增）** —— 新对话发出第一条消息时，右侧栏自动展开并切到「轮次轨迹」，不用再点 `+` 去找 tab；每个会话只自动打开一次，已有历史的会话、以及你手动关过的会话都不会再被弹开，窄屏（< 768px）不触发，并在侧边卡片设置里提供「首轮自动打开」开关（默认开）。
- **分段加载历史（v0.12.0 起；v0.12.1 改为直接复用会话窗口）** —— 轨迹不再自己定义分段，而是直接消费对话视图正在用的那份**会话历史窗口**（`sessions.binding().eventSource`，已在内存里，零额外网络），首载轮数 = 对话区当前显示的轮数；顶部「加载更早的历史」直接调用会话自己的 `session.loadOlder()`，所以聊天区翻页时轨迹同步长出来。计数显示「最近 N 轮」并在页脚标明已加载范围，滚动到顶自动续载、插入后恢复视口。无 `eventSource` 的旧宿主回退到插件自有路由的「20 轮一段」分页（`direction:'before'` + `turn/start` 对齐）。
- **一键跳回原位** —— 点击轮次行 / 行尾 `↗` 按钮（工具行本身改为展开详情），自动加载历史并滚动到聊天视图 / 轨迹视图的对应行；0.2.0 走 client `uiConversation` 会话视图注册表（`anchorSeq` 节点匹配 + `loadOlder` 翻页），0.1.x 回退旧 session 快照，不依赖 DOM 文本与哈希类名。
- **零 AI 依赖** —— 纯事件折叠，不调用 LLM：零 token、秒开、无失败态。
- **只读零侵入** —— 不改动 DSH 核心：host 一个只读路由 + client 一个 tab，注册即用、卸载干净。
- **增量性能** —— 会话订阅驱动刷新（无定时轮询）；打开只拉尾段、更早历史按需分段；`TrailFolder` 只重折打开中的轮次（O(delta)）；seq-keyed 行追加不重挂。

> 💡 与 [dsh-conversation-outline](https://github.com/YesSanSan/dsh-conversation-outline) 互补：它用 LLM 为每轮生成一句话标题做「对话大纲」；本插件零 AI、按轮次折叠「轨迹」。两者注册不同的 tab，可在 better-sidebar 的 **+ 菜单**中同时使用。

## 工具审计（可选，默认关闭）

输入框底栏有一个常驻的「工具审计」图标按钮（卷轴图标，灰色=关闭、品牌色高亮=开启，与旁边的工作区/分支控件同高），按对话生效，默认关闭；首个 `turn/start` 之后按钮仍在，但处于锁定态（保持当时的开关状态，悬停提示「对话已经开始了，工具审计无法再修改」）：

- 开启后，**所有插件注册的工具**（MCP 服务器、dsh-commander、任何已安装插件，不论工具名是什么）的模型可见 schema 会多一个必填 `description` 参数；模型调用时用它写一句「这次调用做什么」（15–30 词，英文说明与 bash 的 description 参数一致），作为审计信息在轮次轨迹行直接显示。
- **宿主与 Agent preset 的 DSH 原生工具永不注入**。判定依据是注册来源而不是工具名前缀：`tools.register()` 同步触发 `tools/change` 时捕获注册栈与 Cordis `internal/get` 的调用方栈，命中 `app.asar` 或 `node_modules/@deepseek-ai/` 的注册视为宿主/preset 原生；仅 `@deepseek-ai/dsh-mcp-client` 这一个 MCP 客户端桥接包与 profile 里的插件包视为插件（`dsh-mcp-resources` 的 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 协议工具属于宿主工具，永不注入，也不算作可注入的 MCP 工具）；`tools.layers` 再区分部署层、preset 祖先层与 agent 自身层；DSH 0.3.0 起层表还包含 included registry（如 `AgentToolRegistry`）与 `tools.restrict()`，插件按每层计算“没有影子时该 Agent 真正能看到什么”。
- 现有 `description` 参数的工具（如 `bash`）不会被改写；全部源码见 `src/desc-inject/provenance.ts` 与 `src/desc-inject/policy.ts`。
- 需要显式干预时，bundle 补丁的 `trace-inspect-desc` 支持：`prefixes`（强制纳入，可覆盖原生判定）、`excludePrefixes`（强制排除，优先于 `prefixes`）、`unknownOrigin`（拿不到来源时按 `native`（默认，宁可漏注入也不碰宿主工具）或 `plugin` 处理）。
- 该参数在工具本体执行前被剥离，MCP 服务端不会收到；会话日志（`tool/call.arguments`）保留原始调用，所以轨迹能显示、工具不受影响。
- **开始对话后不可修改**（首个 `turn/start` 即封存；底栏那枚图标会保持封存时的状态并锁定，不会消失）。只持久化**开启**的会话：记录位于共享存储根 `$DSH_HOME/storages/dsh-trace-inspect/tool-description/<sessionId>.json`（`version: 1`，`enabled: true` + `updatedAt`）；关闭会删除该记录、默认状态不写盘，没有记录时按下面的继承 / `enabledByDefault` 规则解析（通常为关闭）。
- **旧数据自动迁移**：首次加载时把旧目录 `$DSH_HOME/dsh-trace-inspect/tool-description/` 整个备份到 `$DSH_HOME/storages/dsh-trace-inspect/backup/legacy-tool-description-<时间戳>/`，只迁 `enabled: true` 的记录到共享存储根，随后删除旧目录（旧的 `enabled: false` 文件不会迁入）；迁移失败会保留旧目录并继续兼容读取。启动时还会清理关闭 / 损坏 / 临时文件，开启记录上限 512 个（超出淘汰最旧，避免文件数无限增长）。
- 子 agent 继承父会话的选择；从未选择过的会话使用 bundle 补丁里的 `enabledByDefault`（默认 `false`，没有全局开关）。
- 中途新增的工具 / MCP 会在 `tools/change` 时同步对账并自动注入；已经在注入的工具不会因后续工具变化而掉装饰。

命令：`/desc-inject on|off|status`。实现是 `dsh-trace-inspect/desc-inject` Host 子插件（bundle 补丁行 `trace-inspect-desc`），用按 agent 的 scoped 影子定义，不改写全局工具定义、不引入运行时依赖。DSH ≤ 0.2.x 的影子会带上原注册的 `when` 可见性门（例如 commander 只在指挥官会话可见）；DSH 0.3.0+ `when` 已移除，插件改为按层表实时镜像每个 Agent 的可见性（含 `AgentToolRegistry` 与 `tools.restrict()`），在 `tools/change` 与 `session/event` 时对账，源工具被隐藏/限制/移除的影子一并收回，不会让条件工具泄漏到其他会话。

## 安装

**前置**：DSH 插件宿主 + [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)。本插件把 better-sidebar 声明为**可选 peer**——未安装时插件照常加载、只是不注册 tab（inert，无副作用）。

### 方式一：从 GitHub 安装（推荐）

先装 better-sidebar，再装本插件：

```sh
npx @deepseek-ai/dsh plugin --profile desktop add dsh-better-sidebar
npx @deepseek-ai/dsh plugin --profile desktop add github:xx529/dsh-trace-inspect
```

> 使用 Web profile 时把 `--profile desktop` 换成 `--profile web`。
>
> 也可以安装当前 Release 的预构建 tarball：
>
> ```sh
> npx @deepseek-ai/dsh plugin --profile desktop add "https://github.com/xx529/dsh-trace-inspect/releases/download/v0.12.29/dsh-trace-inspect-0.12.29.tgz"
> ```
>
> ℹ️ **本仓库未发布到 npm**：`dsh-turn-outline` 是上游 Andor-Z 的包的 npm 名（那是另一个插件，不含本仓库的详情增强）。请用上面的 GitHub 安装方式，或从源码本地打包安装。
>
> ℹ️ **版本线说明**：**0.3.0 起以 DSH 0.2.0-rc.x 为主线**（DSH Desktop 2.0.17 内置运行时 + better-sidebar 0.24.1 实测联调；跳回走 `uiConversation` 会话视图注册表，host live 路径用 `snapshotEvents()`）。**0.12.23 起同时适配 DSH 0.3.0-rc.3**：`desc-inject` 改用 0.3 的层表/`getAll/get` 可见性接口，`engines.dsh` 为 `<0.4.0`、React peer 接受 18/19；已在 DSH 0.3.0-rc.3 隔离 profile 实机验证通过（2026-12-19）：真实 rc3 `ToolsService` 影子工具/可见性探针 12/12，右侧栏「轮次轨迹」页签实际渲染当前会话轮次且无控制台错误（辅助 `better-sidebar@0.35.1`；临时 Node 24.22.3 + 临时 DSH/profile，未改当前 desktop profile）。0.1.x 线继续回退兼容——**better-sidebar 0.18.0 + DSH 0.1.2-rc.1** 与 **better-sidebar 0.17.1 + DSH 0.1.1-rc.x（stable）**：旧宿主上插件自动走旧快照跳转与 `.events` live 路径，无需任何配置。注意 better-sidebar 0.18.0 仅支持 DSH 0.1.2-rc.1+：更旧的 stable 宿主（0.1.0-rc.8 ~ 0.1.1-rc.2）请固定安装 `dsh-better-sidebar@0.17.1`。
>
> **DSH 0.4.0-rc.2（2027-01-02，0.12.30）**：`engines.dsh` 补 `>=0.4.0-rc.2 <=0.4.0`。隔离 rc.2 实跑：Host `include:trace-inspect` / `include:trace-inspect-desc` active，`/trace-inspect/api/events`、`/trace-inspect/api/tool-audit` 200；better-sidebar 0.37.0 下轮次轨迹页签可在真实会话打开，页面无错误。无运行时行为改动。
>
> **DSH 0.3.0-rc.5（2026-12-26，0.12.27）**：运行宿主实读 `0.3.0-rc.5`，`include:trace-inspect` 与 `include:trace-inspect-desc` 均 active；上游 rc.5 实机 UI 冒烟「轮次轨迹」页签正常。`engines.dsh` 显式补 `>=0.3.0-rc.5 <0.4.0` 段（`<0.4.0 || >=0.3.0-rc.5 <0.4.0`）。仅元数据，无运行时行为改动。
>
> **DSH 0.3 路由鉴权修复（2026-12-29，0.12.28）**：`/trace-inspect/api/tool-audit` 与 `/events`、`/attachment`、`/tool-detail` 显式声明 `auth: loopbackRouteAuth`（loopback 同源 → `anonymous`；其余 → `deny`）。DSH 0.3 的默认 `required` 曾把 dsh-commander 换代时的无 cookie 本机 POST 401 拦截在 handler 之外。完全退出重开 DSH 后生效；只有之后的新轮换 / 新绑定会新写审计记录。

### 方式二：源码本地安装（开发 / 离线）

```sh
git clone https://github.com/xx529/dsh-trace-inspect
cd dsh-trace-inspect
pnpm install && pnpm build && pnpm pack     # 产出 dsh-trace-inspect-0.4.0.tgz
npx @deepseek-ai/dsh plugin --profile desktop add "file:$(pwd)/dsh-trace-inspect-0.4.0.tgz"
```

### 重启与启用

重启 DSH（host 改动需完整重启；client 改动硬刷新 Cmd/Ctrl+Shift+R 即可）。打开 better-sidebar 侧边栏的 **+ 菜单**，选择「轮次轨迹」。

### 卸载

```sh
npx @deepseek-ai/dsh plugin --profile desktop remove dsh-trace-inspect
```

## 快速开始

1. 按上文安装并重启 DSH。
2. 打开任意会话，在 better-sidebar 侧边栏 **+ 菜单**添加「轮次轨迹」。
3. 轨迹按用户轮次折叠展示；点击工具行即在侧栏内展开详情（`参数` / `结果` / `原始`），行尾 `↗` 定位回对话原位（聊天视图 / 轨迹视图都支持）。
4. 需要时用轮次 / 工具筛选 chips 收起无关内容。

## 架构

```
host（Node）  inject: ['webServer','sessionQuery','sessions']
  POST /trace-inspect/api/events { sessionId, afterSeq }                     ← 前向增量页
  POST /trace-inspect/api/events { sessionId, direction:'before', maxTurns?, beforeSeq? }
                                                                            ← v0.12.0 分段历史
  → 活跃会话：借用 live store 冻结快照（0.2.0 经 snapshotEvents()，0.1.x 读 .events；
    O(1) 探测 + O(delta) 投影，零深拷贝）
  → 冷会话：sessionQuery 持久化日志 + lastSeq 缓存（LRU + 字节上限）
  → 分段：以 turn/start 为锚、回溯到该轮用户输入，每段 ≤ maxTurns 轮（默认 20）
    且 ≤ 2 MiB；预算超出时丢最旧的轮次，最新一轮必发（hasOlder 语义）
  → 响应逐页：前向 ≤ PAGE_SIZE 事件 / hasMore；回向 ≤ maxTurns 轮 / hasOlder
    + 字段裁剪（tool/call 参数 ≤ ARGS_CAP=32 KiB，tool/result content ≤ 32 KiB）
  → 200 { events, hasMore | hasOlder } / 400 / 403 / 404 / 405 / 413

client（浏览器）  inject: ['sessions','uiConversation','betterSidebar']（后两者可选 peer）
  → registerTab({ id:'trace-inspect', single:true, description })
  → 跳回：0.2.0 走 ctx.uiConversation 会话视图注册表（chat/trajectory target）；
    0.1.x 回退 session snapshot 的 chat.nodes / views 字段
  → 会话订阅驱动刷新（session.subscribe + 0.2.0 eventSource，无定时轮询）
  → 首选：直接折会话窗口 entries（eventSource，与对话同一分段）；loadOlder() 调会话自己的
    session.loadOlder()；append 增量折叠，replace/prepend 重折一次
  → 回退：无 eventSource 时走自有路由的尾段 + beforeSeq 分段（20 轮/段）
  → 增量折叠（TrailFolder：只重折打开中的轮次）+ seq-keyed 行（追加不重挂）
    + 按轮次 React.memo + 三级折叠 + 工具筛选 chips
  → 步骤详情（v0.4.0）：按 callId/seq 关联 tool/call 与 tool/result，遵守
    surfaceOp（append 合并 / replace 改写目标步）；详情带按需渲染 JSON 树与
    Markdown（未展开的步骤零额外 DOM）
```

## 性能设计（v0.2.1 引入，v0.12.0 增补分段加载）

- **首载 = 会话窗口（v0.12.1）**：DSH 客户端本来就维护着对话视图的历史窗口（0.2.2：≥50 条消息 / ≥2 轮，最多 500 条，尾部对齐到轮边界）并暴露 `loadOlder()`；轨迹直接折这份窗口，所以首载量、翻页节奏都与对话视图完全一致，**没有额外请求**。只有没有 `eventSource` 的旧宿主才回退到插件路由的 20 轮分段。
- **host 不再对整份日志做深拷贝**：旧的 `listEvents` 探测与 `readSession` 读取会对每个事件 `structuredClone`（活跃会话约 3 次全量深拷贝/请求）。现在活跃会话直接借用 store 的冻结事件快照（0.2.0 的 `snapshotEvents()` / 0.1.x 的 `events` 属性，复用不变数组），探测 O(1)、取增量 O(delta)，全程同步零拷贝。
- **响应逐页 + 裁剪**：每页最多 `PAGE_SIZE` 事件且总字节不超过 `PAGE_BUDGET_BYTES`（2 MiB，`hasMore` 续拉，首载渐进渲染）；事件只投影折叠与详情所需字段（文本截断到 `TEXT_CAP=2 KiB`、tool 参数到 `ARGS_CAP=32 KiB`、tool 结果 content 到 32 KiB，图片只留 `{attachmentId,mediaType,bytes,width,height,name}` 不内联 base64）。
- **client 增量折叠**：`TrailFolder.push()` 每事件只消费一次，`snapshot()` 复用已封口轮次的 TrailTurn 对象（身份稳定 → `React.memo` 只重渲染打开中的轮次），每轮刷新从 O(n) 全量重折降为 O(delta)；重复/重发的分页被 seq 水位线丢弃。
- **行 key 用 seq**：新步骤追加时行在其 DOM 原位 reconcile，不再索引平移导致整段卸载重挂。

## 权限与数据

- **会话日志**：host 只读路由 `POST /trace-inspect/api/events`，浏览器同源 + Host 头信任围栏；只读不回写、不改动会话。
- **零 LLM 调用**：不向任何模型发送内容，无 token 消耗。
- **不读取凭据**：除会话事件外无其他网络 / 文件访问；无用户配置、无持久化存储（tab 状态随 better-sidebar 布局持久化）。

## 兼容性

| 项 | 值 |
|---|---|
| 平台（主线） | DSH 0.2.0-rc.x（DSH Desktop 2.0.17 内置运行时实测；web/desktop profile）；DSH 0.3.0-rc.3（0.12.23 适配：已在 DSH 0.3.0-rc.3 隔离 profile 实机验证通过，2026-12-19：`desc-inject` 探针 12/12 + 「轮次轨迹」页签实际渲染无错误；辅助 better-sidebar 0.35.1） |
| 平台（回退兼容） | DSH 0.1.2-rc.1 / 0.1.1-rc.x（stable 线） |
| 引擎 / peer | `engines.dsh: "<0.4.0 \|\| >=0.3.0-rc.5 <0.4.0 \|\| >=0.4.0-rc.2 <=0.4.0"`、`engines.node: ">=18"`；`dsh-better-sidebar`（可选 peer，`>=0.17.0`；未装则 inert）、`react`（`^18.2.0 \|\| ^19.0.0`，DSH client 种子注入） |
| 构建 | TypeScript + esbuild，无运行时 npm 依赖 |
| 测试 | vitest 746 用例 / 27 文件（fold / folder / detail / wire / json-tree / markdown / zoom / attachment / detail-styles / jump / tab / host / desc-inject + 两组独立对抗验收） |

> 0.12.27（2026-12-26）起 `engines.dsh` 已包含 `>=0.3.0-rc.5 <0.4.0` 分支；运行宿主实读 DSH 0.3.0-rc.5，`include:trace-inspect` 与 `include:trace-inspect-desc` 均 active，rc.5 实机 UI 冒烟页签正常。

## 开发

```sh
pnpm install          # pnpm 10+ 拦截构建脚本时按提示允许 esbuild（见 pnpm-workspace.yaml）
pnpm typecheck        # tsc --noEmit
pnpm test             # vitest run
pnpm build            # esbuild → lib/index.js + lib/client.js（含 bundle 契约自检）
pnpm check:lib        # 校验提交进仓库的 lib/ 与 src/ 一致（CI 同款门禁）
pnpm pack             # 产出 dsh-trace-inspect-<version>.tgz（prepack 自动重新构建）
```

布局：`src/index.ts`（host 路由）/ `src/client/`（tab、折叠模型、详情组件）/ `tests/`（vitest + jsdom）。

> **`lib/` 是提交进仓库的**：官方安装路径是 `... add github:xx529/dsh-trace-inspect`，而 git 来源的插件在 pnpm 的构建脚本闸门下不保证跑 `prepare`，所以两个构建产物随源码一起提交（构建可复现，CI 用 `pnpm check:lib` 防漂移）。改了 `src/` 记得跑一次 `pnpm build` 并一起提交。

贡献方式：fork → 修改 → `pnpm typecheck && pnpm test && pnpm build` → 提 PR。

## 故障排查

| 现象 | 含义 / 处理 |
| --- | --- |
| **+ 菜单里没有「轮次轨迹」** | 确认 better-sidebar 已安装且版本为 0.17.x；确认插件已加入 profile（`dsh plugin --profile desktop list`）；host 改动后需完整重启 DSH |
| 页面报错 / 样式错乱 | client 改动后未硬刷新：Cmd/Ctrl+Shift+R |
| 冷会话没有轨迹 | 先在会话中任意产生新事件（或激活该会话）再打开 tab；只读路由只回放已持久化的日志 |
| 更新插件后不生效 | host 半变更需 `remove` + `add` 重装（同版本号重装可能被 pnpm 缓存跳过，见方式二） |
| **市场更新后还是旧版本** | dshmarket 安装路径有 24h 发布冷却闸（供应链防护），新版本发布不足 24h 会被静默跳过（exit 0 不报错）。本仓库从 GitHub 安装，不受该闸影响：`npx @deepseek-ai/dsh plugin --profile desktop add github:xx529/dsh-trace-inspect` |
| **展开详情带后看不到结果** | 该步的 `tool/result` 可能尚未到达（仍在运行），或历史结果被压缩插件替换（此时显示的是替换后的摘要，底部有 `已被压缩替换（seq #N）` 标注）；图片块只显示占位 chip（当前版本不解析附件 URL） |

## License 与安全

[MIT](LICENSE)。安全问题请通过 [Issues](https://github.com/xx529/dsh-trace-inspect/issues) 私密反馈，或先邮件联系原作者，再公开披露。上游项目：[Andor-Z/dsh-turn-outline](https://github.com/Andor-Z/dsh-turn-outline)（本分支的折叠与跳转逻辑来源）。

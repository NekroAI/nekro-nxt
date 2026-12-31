# Server Host

该应用拥有 NekroNXT 的生产 DSH Host roster，并把 DSH Agent Loop 适配到 Channel Runtime。当前 roster 装配 Session、JSONL Persistence、System Prompt、Tool Runtime、Agent Loop、checkpoint、Session compaction、LLM retry、工具结果裁剪、工具超时、Spill、官方 in-process 子智能体、DeepSeek Web Provider、通用 pi-ai 模型路由和官方 DeepSeek 多模态路由；频道通信、历史、Asset、批量图片检查、子智能体控制、网页搜索、文件和 Shell 工具都按智能体 Revision 在根 Session Scope 注册，不照搬 DSH CLI 的全局工具面。委派立即返回子会话 ID，child 在后台运行，完成后向父 Session 投递完成通知；Host 使用 DSH 公开 Scope 父链让 child 加入精确父 Scope；child 自动继承父 Revision 的非沟通工具，频道发送、结束回应义务、撤回、戳一戳和子智能体协调仍由根 Session 独占。

Session 身份、固定 Revision、频道、Episode 与可选运行资源由 `SessionRegistry` 的同一记录持有。`SessionRuntimeProjection` 读取该记录并拥有运行状态订阅、频道通知合并与计时器释放；`HostModelSettings` 通过 DSH 公开服务处理模型目录、配置、凭据和隔离连接测试。`PersistentExtensionMounts` 拥有持久扩展工厂、Session 挂载和 RPC 注册；同一版本初始化互斥，关闭等待进行中的初始化和卸载，释放失败向调用方上报。创造任务批准、停止的并发检查和状态提交由共享 `DynamicAuthoringService` 执行；HTTP 仅解析契约、调用宿主入口并投影结果，服务的提交通知供各入口共同订阅。`SessionImageContext` 负责图片投影、驻留诊断和压缩后恢复，共用同一 Session 注册表；附件读取继续核对频道访问范围。`DshHostRuntime` 保留对外适配入口，固定包版本与内置设置所有者来自 `dsh-roster.ts`。

`DynamicAuthoringRuntime` 拥有动态候选续接与审批订阅；`AuthoringApplicationService` 协调验证、保存及任务提交，并在关闭时等待保存结束。`HostQueries` 批量读取快照关联事实，HTTP 按创造、连接、扩展、设置和工作区注册路由；共享契约读取与错误响应由 `host-route-support.ts` 提供。

人设 Revision 的权威内容是 `PromptDocumentV1`。无引用时 Host 继续注入原始纯文本；存在平台用户、频道或扩展引用时，Host 解析当前可用状态，使用转义后的 `<nxt-persona-document>` 内联标记，并先注入固定引用协议。展示名称和扩展描述始终作为不可信数据，引用不扩大权限、频道访问或工具目录。

`NekroRuntime` 是生产组合根：它拥有 Core SQLite、Channel Runtime、Extension 恢复、本地凭据目录、统一 `AdapterRegistry`、`ConnectionApplicationService` 和 `ExtensionLifecycleCoordinator`（`runtime.extensions`）。`ConnectionApplicationService` 独立持有连接运行实例、诊断、测试结果和订阅，负责创建、恢复、挂载、安全间隙与停止；组合根按依赖顺序调用其生命周期。第一方 Adapter 只从 `@nekro-nxt/adapter-builtin-roster` 的贡献集合注册；Server 不导入、比较或投影任何具体 Adapter 名称、key 和协议字段。内置与动态安装 Revision 走同一创建、恢复、测试和停止路径；Secret 只由 Host 凭据存储解析，Core 只保存引用。系统单例内置频道通过 Descriptor 的 `internal` kind 和 Runtime 的 `localChannel` 自动发现。Adapter Revision 切换会暂停该 key 的新入站，等待关联 Session 进入安全间隙，再停止全部 Connection Runtime；任一 `stop()` 失败会聚合上抛并恢复已停止的连接，不提交安装变化。启动顺序是内置 Registry → 扩展本机实例（适配器在此注册）→ Connection → 智能体挂载，关闭时反向撤销并等待静止。

频道活动设置分两层：具体 Connection 保存默认开启列表，Binding 保存按频道的布尔覆盖；Channel Runtime 每次触发和恢复时重新解析最终值。用户 Connection 删除前先停止相关 Channel lane 与 Adapter Runtime；保留频道数据时归档原 Connection 供明确恢复，选择同时删除时再清理 Connection 范围内的频道和运行事实。系统单例不进入删除流程。

Host 分别接收 Channel Inbound 和 Connection Inbound。两条入口都按 Connection 所属 Registry 贡献验证 Adapter、活动 scope 和 Channel kind；失败时拒绝提交并发布诊断。Connection Event 通过 `/api/connections/:connectionId/events` 分页和 `connection-fact` SSE 投影，只进入连接详情，不进入 Channel Runtime、Episode 或智能体上下文。Snapshot 透传完整 Descriptor 与每个 Runtime 的活动能力，Web 不依赖 Server 维护全局活动表。

Host Adapter 产物先在候选 Registry 执行 factory，实际 key、API 版本和 descriptor digest 与验证证据一致后才进入产品 Registry。安装、更新、回滚和卸载通过 `/api/extensions/:extensionId/installation` 提交；网络不通或凭据失效形成 Connection 诊断。全局 Adapter Client Runtime 接受 Catalog 声明的富消息、连接创建/状态/测试和频道检查器 Slot；富消息 id 使用 `<adapterKey>:<kind>`，其他 Adapter Slot id 等于 `adapterKey`。带 `host-page` 的 Adapter Revision 同时进入 Host UI 页面目录。

`DshHostRuntime` 继续只拥有 DSH Agent handle、Episode handoff、频道回复守卫、图片投影、压缩后视觉恢复和智能体作用域扩展；Adapter 和 Core 不能通过 DSH Context 互相读取数据库。应答型 Turn 第一次缺少成功的 `send_channel_message` 时通过公开 `agent/turn-stopping` 接缝在同一 Turn 提醒一次，第二次仍缺失则持久投影为 `unreplied`，不自动投递模型原始文字。根频道环境说明如实告知普通模型文字不可见、同一 Turn 可多次发送，并建议把高噪声工作委派但不强制路由；child 继承完整人设和频道背景，只通过普通最终输出或公开 `send_message` 回报父级，不读取父 transcript。人设和成员偏好可以减少过程消息，Host 不增加中途计时或自动进度。模型可见的入站、出站、Handoff 和历史统一使用 `logicalMessageId`，quote 只在当前频道展开一层。图片是否走原生路径只取决于 DSH 模型目录的 `inputModalities`；缺失声明按文本路径运行，不能按模型名推断。

动态创造以持久 Authoring Task/Attempt/Event 账本拥有用户任务，DSH Plugin/Package/Run ID 只是当前进程的临时执行身份。根 Session 的所有直接 child 可以调用同一个 Runner；Cordis owner 在入口按公开 Session Header、在线根 Agent、Channel、Episode 和不可变 Revision 规范化到根 Session，另一棵树、孙级和陈旧调用拒绝。`nekro_nxt_extension_define` 在 DSH Define 前接收并预检源码、页面、权限和 CSS/SVG 资源；旧 `cordis_define` 继续兼容不带这些元数据的普通动态包。专属页面必须同时注入 `pages` 和 `ui`；Inspect 与开发上下文提供版本化 `nxt-host-ui-design-v1` 责任契约，明确 Host 拥有背景、外边距和根滚动。浏览器从真实 DOM 上报 UI Kit 组件清单及页面 Insets、内容轴、标题区分和横向溢出，Server 逐入口复核；默认交互控件、裸表格、缺少标准页面框或几何证据会被 Client Guard 拒绝。普通智能体首次确认后，风险摘要不变的同任务修订自动运行；`dynamicClientApprovalPolicy: automatic` 对风险扩大也保持完全自动。审批、验证、Authoring continuation 和最终运行结果仍归根 Episode，并通过安全间隙注入根 Session。冷启动从 `workspaces/<agentId>/authoring/` 重建 Runner 临时身份和原启用意图，不能恢复时写 `interrupted`。

Task 的候选可以在智能体收尾前短暂进入 `ready`。Task 身份保存会先等待该 Session 的 Authoring continuation 和 Agent Loop 全部静止，再重新核对最新 Attempt；期间出现新候选时拒绝保存旧 Attempt。这个等待只保护 Task/Attempt 精确保存，不把动态运行、保存 Revision 和安装/启用合并成一个提交点。

一个扩展可以同时提供工具、面板、工具视图、适配器、富消息渲染器与页面（Manifest V7，见[扩展形态统一](../../docs/decisions/accepted/2026-10-09-扩展形态统一.md)）；未知贡献与错误 key 会被拒绝。动态候选的 Host 源码统一按保存后的 factory 契约包装运行：factory 顶层可用本机层 `nxt`（挂载后可用）、`harness.onInbound`/`onJob`，挂载内可用 `ctx.config()`。含 Client 半边的候选必须在创造工作台中真实渲染：面板覆盖每种声明密度与明暗主题，工具视图覆盖 chip 与 card，并渲染富消息渲染器与页面，实际页面和权限必须与 Define 时的风险声明完全一致；Host-only 候选也必须完成真实 Tool/RPC 调用。编排模式下的 Tool 验证通过 `run_code` 调用候选工具，保留当前智能体的权限与工具执行策略，不临时放开模型直调；RPC 仍通过 Runner 验证。验证成功后 Task 才进入 `ready`。保存 API 优先使用 `taskId + attemptId`，只接受当前最后一个已验证候选；旧 `agentId + episodeId + pluginId + packageId` 暂时保留兼容。页面证据包含入口、对象列、权限和资源，Adapter 验证还覆盖注册、启动、入站、出站、凭据隔离、WebSocket/HTTP/状态存储和停止静止。扩展 Revision 的验证证据保留生成证据时的实际 DSH 版本；升级不会改写或拒绝旧版本证据，新验证使用当前锁定的 rc.2。

Host UI 页面由独立 Runtime 承载。页面实例、显隐、跨扩展顺序和权限批准来自 Host 快照；Server 为精确 Artifact 提供页面 Client/CSS/SVG、类型化产品服务、扩展命名空间状态、事件订阅和受控网络请求。网络请求逐跳校验获准 origin，并把已验证的公网地址固定到实际 socket，阻断私网、loopback、链路本地和 DNS 重绑定。Credential 明文不进入 SQLite，也不返回 Client；`credentials.write` 生成五分钟、owner 与 Adapter 绑定的一次性 token。Client 加载失败写页面诊断，不撤销已成功的 Host Installation 或 DSH Loader Activation。

持久 Extension Host factory 在安装到本机时执行一次（本机实例），拥有 RPC、适配器、入站钩子与定时任务处理；返回的 Cordis Plugin 是智能体挂载，向每个启用它的智能体的每个 Session 挂载 Tool Fiber。Client Artifact 只服务当前安装的 Revision；面板 RPC 由 Host 核对锚点后把 `caller` 交给扩展；stale build 与未安装 Revision 被拒绝，Client 失败不回滚 Host Tool。

生产入口用 `backups/host.lock` 持有整个进程生命周期的数据根独占权，正常运行和离线恢复都不能与另一实例共享可写数据根；`backups/upgrade.lock` 另行约束升级协调。共享 `HostUpgradeCoordinator` 在存储所有者打开前完成 preflight 与完整恢复点，journal 分别记录打开存储、检查并恢复 Runtime、准备 HTTP/TLS、开放 Admission 的结果。必需步骤失败进入 `recovery`；HTTP/TLS 准备完成后才开放 Admission，业务接口与 readiness 在最终就绪前返回 503，Desktop 还需核对同包 Release。开放运行后不能无条件回退数据。

`prepareDshSessionStorage()` 检查旧 `sessions.sqlite` 的 application id、schema 15/17 与 `quick_check`，通过 SQLite backup 发布 `dsh/session-archives/schema<版本>-<源摘要>/` 后才退休源文件；不写 DSH 私有表。归档包含数据库快照、原始伴生文件和带内容身份的 manifest。新会话使用公开 JSONL Provider，目录为 `dsh/sessions/`，由 `dsh/session-storage.json` 标明 `jsonl-v4` 身份。未知版本、错误所有权或无法识别的非空目录拒绝启动，不静默重置。

归档后，Core 在同一事务中关闭 opening/active Episode、取消 pending/claimed Admission、中断未完成创造任务、登记绑定的入站截止边界及迁移凭据。迁移身份绑定旧存储内容，不依赖产品 commit；重复启动不会重置新的会话。聊天、附件、Revision、Binding 和 Extension 安装/启用事实保留，Binding 创建时间不变；截止边界以前的消息不自动补答，下一条新入站按触发策略创建新 Episode。已提交出站遵守既有去重、回执和不确定投递规则，不重跑旧工具。

正常关闭与升级重置不同。上游 `AgentHandle.dispose()` 会清空 pending inbox，因此 NXT 先 `cancel(..., { keepInbox: true })` 并等待静止，将待处理消息写入 `dsh/shutdown-inbox/<Session摘要>.json`，再释放句柄。下次 `agent/created` 通过公开 `inbox.append()` 恢复未消费的消息 ID，flush 成功后删除 journal。这是关闭事务暂存，必须备份，不是长期第二会话库；已经因升级退休的旧 Session 不通过它续跑或补答。

每个根 Session 通过常驻系统提示和 `nekro_nxt_channel_context` 获得 Host 权威的 Channel/Episode 身份；发送、历史、Asset 与该只读工具都绑定当前频道。正在运行的版本、构建号和发布渠道由只读工具 `nekro_nxt_version` 按需查询，不写进系统提示，升级后不会过期。Episode handoff 只总结该 Episode 已准入的 Channel Event 与自身 Outbound，上一份派生 handoff、频道原文和智能体旧出站分区标注；最近 12 条频道原文仍作为独立恢复窗口注入。摘要请求不设置 `maxTokens`、使用 180 秒边界，任何摘要失败都降级且不阻断 rollover。

图片策略随人设和模型进入不可变 Revision。视觉主模型按 MessagePart 顺序收到原图，同一 Surface 以 Asset `contentDigest` 去重；`asset_inspect_images` 接受 1–20 张图片、整批 `question` 和逐图 `focus`，视觉主模型直接收到 Tool Result ImageBlock，文本主模型只接收辅助视觉模型经 Schema 校验的结构化证据。辅助调用不拆批，只允许一次不重发图片的 JSON 修复，并在同一 Session 以频道、模型、有序 digest、问题和协议版本精确缓存。所有调用写 log-only terminal audit，Snapshot 检查器投影视觉驻留、重复跳过、最近检查、Token usage、恢复和阻塞项。

Compaction 使用 `NekroNxtCompactionEngine` 继承 DSH `BasicCompactionEngine`，不替换摘要算法。成功提交后从当前频道最近策略窗口恢复已离开 Surface 的不同图片；恢复消息只属于 DSH 上下文，不创建 Channel Event 或主动回复，并以 compaction ID 幂等。TokenMeter 会从最旧候选开始缩减，避免形成“压缩—恢复—再压缩”循环。DSH 请求图片版本通过 rc.2 官方 `readImageRequest` 投影器缓存在 `dataRoot/dsh/request-images/`，canonical 原件仍只属于 Asset Service。

模型供应商通过 NXT Host Profile 组合 DSH `dsh-llm-pi-ai`、官方 DeepSeek 适配、`dsh-settings`、`dsh-config-editor` 与 `dsh-credentials-local`：Web 设置页从 DSH 可配置供应商目录读取候选，通过 DSH settings 保存 profile，通过 DSH credentials 只写保存 API Key，并可调用 DSH 模型发现。有效配置的官方 `deepseek-official` 路由由固定 Profile 入口装配，默认目录包含明确声明图片能力的视觉模型；`NEKRO_LLM_PROVIDERS` 中同名路由会从 pi-ai 列表排除，避免双重注册。设置页“测试连接”把当前未保存的 Key、Base URL、协议与模型 Draft 交给 Server；通用 Draft 仍在隔离 Cordis Context 中挂载一次性 `LlmRuntime + dsh-llm-pi-ai` 和只读内存凭据 Provider，执行最小请求后完整 dispose，不修改 Settings、Credential 或实时 Adapter registry。页面未填写新 Key 时只在 Server 内回退当前 Credential Reference。设置和凭据持久化在主要数据目录的 `dsh/` 下，Server 重启后自动恢复；API 快照继续从实时 `ctx.llm` registry 投影模型列表，NekroNXT 不维护第二份供应商或模型目录。环境变量仅保留为无页面部署的可选组合层，不是本地产品的日常配置入口。

`GET /api/events` 直接推送频道消息和裁剪后的工作轨迹；历史与轨迹 REST 只用于首载、翻页和重连对账。可回放帧带 `id:`，内存窗口响应 `Last-Event-ID`，过期则让前端 REST 对账。接线见 `docs/08-接线与Server宿主设计.md`。

`WorkspaceProjections` 拥有工作区读模型和运行控制：按观察者的频道活动与已读、关注聚合与忽略、排队上下文、停止当前任务、投递处理、活跃度统计和智能体外观/头像。观察者身份由 `viewer.ts` 从 `x-nxt-viewer` 解析；远程管理入口剥离客户端自带值并写入已认证设备身份。关注检查在快照失效、动态变化和出站事实后合并执行，只在 revision 变化时推送 `attention-changed`。轮次的 `startedAt`、`endedAt` 与 `triggerEventId` 由 `channel-runtime-events.ts` 从 DSH Session 日志派生：DSH 在 step 开始时拼接收件箱，因此该轮首次模型输出前记录的频道输入是触发者。

公开容器入口是设备鉴权安全入口，同一端口按首字节同时接受 HTTPS（自动自签名证书）与 HTTP。`NEKRO_HOST=0.0.0.0` 必须同时设置至少 32 个字符的 `NEKRO_MANAGEMENT_KEY`；证书写入 `/data/host/tls/`，实例身份和设备写入 Core SQLite。除健康、实例描述、登录页、品牌图标和配对/登录/设备 Session 必要端点外，产品页面、API、SSE、Asset 与 Extension Client 默认要求设备 Session；未登录的页面请求跳转 `/login`，Mutation 同时校验同源与 CSRF。Desktop 用管理密钥参与 HMAC proof 配对，浏览器在登录页提交管理密钥并以 HttpOnly 设备 Cookie 保持 30 天登录；`NEKRO_TRUST_PROXY=1` 时信任反向代理的转发协议与主机。轮换管理密钥会撤销全部设备。协议见 [Desktop 多实例与设备鉴权](../../docs/decisions/implemented/2026-08-23-Desktop多实例与设备鉴权.md) 与 [服务器网页访问与浏览器登录](../../docs/decisions/implemented/2026-10-07-服务器网页访问与浏览器登录.md)。

当前锁定 DSH 的 `frontend-static` 只服务真实文件和明确的 index 路径，未知路径返回 404。Server 因此为 NekroNXT 的产品页面前缀显式注册 SPA index 路由；`/api` 和不存在的 Asset 仍保持各自的 JSON/404 语义，不能用全局 index 回退掩盖错误路径。

通用 DSH 配置面直接投影当前 Host：`GET /api/dsh/plugins` 返回固定生产 roster 的包身份、版本、来源和实时 Settings namespace，内置包不按运行验收或外部服务结果评级；`GET /api/dsh/settings` 返回所有可安全上线的脱敏 Settings descriptor。`agent-loop` 与 `shell` 等运行时 namespace 归入实际内置包，未知运行时注册项作为其他扩展显示。路径级修改走 `POST /api/dsh/settings/:namespace/mutate` 并强制 `expectedRevision`，凭据只通过 `describe`、`PUT` 和 `DELETE` 端点读状态或写入/清除，响应和日志不返回值。Settings/Credentials 提交事件通过同一 SSE 通知产品中的通用配置表单刷新；DSH 原生 WebUI 不接入。

Settings 迁移由 `dsh-host-profile.ts` 拥有：旧 `dsh/settings.yaml` 保留原字节，固定入口与用户覆盖写入 `dsh/host-profile/`，配置和版本标记一起发布；凭据继续留在独立存储。无效整份文档阻止启动，可识别的不兼容条目隔离并保留修复信息。运行中设置修改继续使用修订冲突检查与安全间隙，不在工具中途替换固定智能体 Revision。

Settings descriptor 离开 Host 前仍通过 `isDshSettingsSchemaWireSafe()` 检查 Secret 的可达性和默认值，无法证明安全的 namespace 不上线，通用 mutation 同样拒绝。新版的 union、intersect、transform 遍历范围由现行实现和 fixture 约束，不沿用旧 Client Schema 包，也不把通用表单当作凭据脱敏边界。

用户 DSH 插件使用独立受管项目安装到 `dsh/plugin-packages/<packageInstallId>/project/`，每个精确版本拥有自己的 lockfile 和 `node_modules`。Server 通过随应用交付的固定 pnpm CLI 和 `process.execPath` 安装，不调用 shell，也不依赖系统 Node/pnpm。安装先使用 `--ignore-scripts`，只有 pnpm 实际报告且静态检查确认的 blocked build 才要求逐项批准；批准绑定精确插件版本和 lockfile 摘要。检查必须证明每个 Bundle 入口能从受管项目解析为普通文件，凭证十分钟失效并清理 staging。staging 校验成功后原子提交；进程重启清理未提交 staging，并把数据库没有对应安装事实的正式目录移入 `plugin-trash/`，不直接删除可能可恢复的包。

生产 `DshHostRuntime` 同时拥有 Host Loader、常驻 Agent Probe Loader 和每个智能体 Session 的 Agent Loader。普通入口同一时刻只能使用一种作用域；Bundle 使用公开 `composeEntries()` 展开后逐入口配置。Loader 的 create/update/remove、`await()` 和官方 Inventory 决定真实结果；智能体作用域变更先等待目标 Session 空闲。Config、Activation、NXT 权限和页面目录只在全部目标 Loader 成功后以一个 SQLite 事务提交，失败时恢复旧挂载。冷启动按入口隔离恢复，坏插件写 `restore-failed` 但不阻止智能体 Session 和其他插件；无存活 Session 的候选通过常驻 Probe 验证，不销毁根 Context Service。移除先关闭包下所有 Activation，任何 dispose 失败都会恢复已卸载 Loader 并保留安装记录和目录。

DSH Settings 使用现有路径级 mutate 与 Credentials；普通 Cordis Config 优先序列化 Schema 表单，没有 Schema 时提供高级 JSON。Secret/credential-ref Config 拒绝持久化。DSH 原生 WebUI 不接入产品，`dsh.client` 只形成“原生界面未接入”提示。安装检查与提交使用进程内 Operation ID，通过 SSE 报告下载、依赖、构建脚本、校验和原子提交阶段。

## 模型套餐登录

供应商可以登录账号、使用订阅套餐额度来代替 API 密钥，目前开放 ChatGPT。在“设置 → 运行引擎 → DSH → 添加供应商”选择“ChatGPT 套餐（登录账号）”，或在 OpenAI 供应商页把凭据切换为“ChatGPT 套餐”，点“Continue with ChatGPT”完成授权。可以添加多个账号，同一时间使用其中一个。

凭据保存在 DSH 凭据文件 `dsh/.credentials.yaml`：正在使用的账号在 `llm-pi-ai/openai`，其他账号在 `nekro-nxt/subscription-openai`。不要把这个文件交给两个同时运行的实例，它们会争用同一个会轮换的刷新令牌。

从其他设备访问或在容器中运行时，授权后浏览器会跳到打不开的 `127.0.0.1:1455` 页面，把地址栏中的网址粘贴回登录框即可。取舍与限制见 [模型套餐登录](../../docs/decisions/implemented/2026-10-16-模型套餐登录.md)。

## 兼容性隔离与重试

生产版本来自 `@nekro-nxt/dsh-compat/release` 的统一矩阵。Extension 缓存绑定运行环境指纹与 ABI，环境变化后重新构建；旧源码 Revision 与验证证据不改写。DSH 插件检查其受管项目与宿主的依赖兼容性，正常恢复不会联网升级或重写用户插件锁文件。

`RuntimeCompatibilityDiagnostic` 的身份包含对象、版本、配置修订与运行环境指纹，检查事实与安装/启用事实分离。扩展恢复失败保留意图并逐项隔离；模型不可用只暂停相关智能体，不选择替代模型。无法确认失败资源已经释放时仍阻止就绪，不能把残留实例标记为已隔离。

认证 `GET /api/snapshot` 的可选 `upgrade` 投影当前运行版本、Session 兼容标识、本次启动的上下文重置和诊断。`POST /api/runtime/compatibility/retry` 接收 `{ objectKind, objectId }`：DSH 插件和供应商走宿主修复，扩展走相应启用/安装所有者的真实恢复，再检查智能体可用性并返回 `{ diagnostics }`。供应商仅尝试现有配置；不支持或不存在的对象报错。Web 成功调用后重新读取快照，不只清除错误标记。

## 数据根与恢复边界

运行日志由 Server 的 `HostLogService` 拥有，在取得数据根锁后、启动升级与 Runtime 前打开。`logs/logs.sqlite` 独立于 Core，工作线程负责读写、分页、清理和导出；`host/logging.json` 原子保存保留策略。运行子模块借用写入接口，宿主在业务资源停止后关闭日志服务。日志异常不改变核心 readiness，关注事项使用缓存状态，不等待日志工作线程。

`/api/logs` 提供组合查询，`/api/logs/events` 使用独立 SSE 和持久游标补齐；来源、详情、设置、Debug 与导出位于同一路径下，继承管理鉴权。`console` 兼容采集可撤销；无法可靠确认归属时不猜测插件身份。页面与导出只消费入库前完成脱敏的记录。具体操作见[查看运行日志](../../docs/site/ops/logs.md)。

`logs/` 是有界运行记录：不进入升级备份，业务恢复时原地保留；恢复阶段允许其中的日志继续变化，但拒绝符号链接或非目录替代。`host/logging.json` 正常参与配置备份。日志保留不扩大 `extension-cache/` 等其他排除项的恢复权限。

凭据值由 `SecretRegistry` 统一登记，日志与模型上下文共用这一份。本地凭据目录和 DSH 凭据文档在启动时预先登记，之后保存、解析或轮换的值随用随登；进程环境变量和 `.env` 中的模型密钥在首次解析时登记。`credential-redaction.ts` 在每个 DSH Host 上挂载：工具结果的规范值、渲染内容、错误信息、附加上下文和 `run_code` 子调用记录中的凭据替换为 `[凭据已隐藏]`（原值、标准与 URL 安全 base64、URL 编码形式），替换先于溢出保存，溢出文件里也只有替换后的文本；参数含有凭据或指向凭据目录、DSH 凭据文档的工具调用直接拒绝，命令和程序文本中的路径识别是尽力而为。成员发来的消息在入库前替换，扩展提供的上下文在进入提示词前替换。少于 8 个字符的值只在日志中隐藏。被拒绝的 `run_code` 子调用参数仍原样留在 DSH Session 日志中，运行视图展示时隐藏。

生产容器使用 `/data`，本地由 `NEKRO_DATA` 或宿主参数指定数据根。组合根当前管理 `core.sqlite`、仅用于旧格式归档的 `sessions.sqlite`、`assets/`、`credentials/`、`dsh/`、`antigravity/`、`extension-data/`、`extension-cache/`、`workspaces/`、`backups/`、`logs/` 和公开入口的 `host/tls/`。Core 拥有 SQLite 格式，DSH Provider 拥有 JSONL Session 格式；Asset Service、本地凭据存储、DSH 服务、Extension Runtime、工作区和 Host 升级/安全入口各自拥有对应目录。`extension-cache/` 与 `dsh/request-images/` 可重建；扩展源码、Spill、工作区和凭据是持久数据，不能按缓存清理。

SQLite 的 `-wal`、`-shm` 是运行期伴生文件，不是独立数据分区，不得手工移动或删除。自动恢复点覆盖主要数据根的持久文件，包括 JSONL、Profile、凭据、插件项目、扩展源码、Asset、Spill、工作区、TLS 与 `dsh/shutdown-inbox/`；明确配置的外置智能体工作区另列根目录。排除 `backups/`、`logs/`、`extension-cache/`、`dsh/request-images/`、`dsh/plugin-staging/`、`dsh/pnpm-store/` 和 socket；SQLite 主库通过 backup API 快照，符号链接只复制链接本身。

恢复点按目标 Release 与运行环境指纹复用，先校验内容再原子发布；完成恢复后重新升级会创建下一代恢复点。离线入口 `--restore-upgrade <backupId>` 必须持有数据根锁；它先保留失败现场，再按 manifest 与恢复 journal 重建数据，成功退出后要求使用匹配的旧程序。该清单目前不自动选择旧程序；外置工作区恢复从 manifest 读取范围并以显式工作区父目录验证，不依赖当前 Core。操作说明见[升级、备份与恢复](../../docs/site/ops/upgrade-backup.md)，可复用流程、验收与剩余限制见 [DSH 升级维护指南](../../docs/dsh-upgrade.md)。

新增顶层项必须记录唯一所有者、当前消费者及持久/缓存和恢复语义；现有布局归并需作为有迁移、备份与恢复验证的独立任务，不能随局部功能静默搬移用户数据。测试使用临时根或本地专用分区，不写常驻 `data/`。`data/` 及其中的工作区副本不属于产品源码，ESLint、Prettier 和类型检查 include 必须排除；公开边界检查禁止 Git 跟踪该目录，不把未跟踪运行产物按产品源码扫描。

`dataRoot` 是 Server 唯一数据根，生产入口会创建 `dataRoot/workspaces/`，并在智能体首次使用开发 Shell 或文件工具时自动创建私有的 `workspaces/<agentId>/`。开发 Shell 的默认 `cwd` 和文件工具的默认 `cwd` 都使用该目录；`workspace-write` 只限制写入位置，DSH read/grep/glob 仍能读取 Server 进程有权读取的宿主文件，因此文件工具默认关闭且界面必须如实警示读取范围。完整文件访问只把已启用文件工具或开发 Shell 的策略提升为 `danger-full-access`，不会单独提供工具，也不改变默认 `cwd`。Host 的 Authoring Attempt 源码固定写入 `workspaces/<agentId>/authoring/<taskId>/attempts/<attemptId>/`，按需创建私有目录；这项 Host 写入不授予智能体文件工具、Shell 或宿主路径访问。高级部署可用 `developmentWorkspaceRoot` 或 `NEKRO_DEVELOPMENT_WORKSPACE_ROOT` 覆盖工作区根，覆盖后仍自动追加 `<agentId>`。

Spill 由 Server 自有的 DSH `SpillStore` 实现写入 `dataRoot/dsh/spill/`，单 artifact 8 MiB、单 Session 64 MiB、Host 总量 2 GiB；每次写入串行核算，重启后重新扫描现有文件。该目录是持久备份数据，不是 Asset 或 Adapter 路径身份。关闭文件工具后已有 locator 仍有效，但智能体不能自行回读，界面与模型提示会要求先重新授权文件工具。

本地开发统一运行根命令 `pnpm dev`：Web 固定监听 `http://127.0.0.1:4961` 并代理 `127.0.0.1:4960` 的 Server；端口被占用时直接失败，不静默落到另一个地址。默认数据根固定为仓库根的 `data/`，不会随 pnpm 的 package cwd 在 `apps/server/data/` 生成平行数据。workspace 库用 `tsdown --watch --no-clean` 重建，避免并行启动时暂时删除 Server 需要的包入口；Server 用 `tsx watch` 监听自身源码和各库的 `dist/*.mjs`，依赖实现变化后会优雅重启。仓库 `data/` 整体排除在 watch 外：Extension 构建缓存虽然会被 Server 动态导入，但安装、更新或删除这些运行文件不得触发 Server 源码重启。不要分别启动一个长期不重载的 Server 进程，否则可能出现前端/路由已更新而进程内 Core 类仍是旧版本的“半新半旧”状态。`pnpm install` 或 DSH 版本族升级后必须完整重启 Web 与 Server；Vite 对 `?raw` Client bundle 的解析路径会跨普通 HMR 保留，长期进程可能继续从 pnpm store 的旧物理目录加载已不在 lockfile 中的 DSH bundle。改完会触发重载的代码后，必须确认 Web 与 Server 快照仍可访问，不能只看 watch 进程还在；规则见 `docs/06-开发与测试规范.md` §6.1。

## Antigravity 会话驱动

[SessionRouter](src/antigravity/router.ts) 在创建会话时按固定的 AgentRevision 选择驱动。模型引用中的 `nxt:acp:antigravity` 是保留的运行引擎标识，模型编号与思考强度来自 agy。其余模型仍交给 DSH。已有智能体不迁移。切换引擎按不兼容配置换代，收尾和交接仍交给原驱动。内置、群聊与私聊共用 ChannelRuntime、Adapter 和出站处理。只有通信工具产生可见发言。

桌面版本地实例直接运行对应平台的原生 agy，官方 Docker 镜像在同一容器中运行。管理员在「设置 → 运行引擎 → Antigravity」按需安装。[安装器](src/antigravity/local.ts)按平台和架构读取 [Google 最新清单](src/antigravity/release.ts)，校验安装包的 SHA-512，在空白目录里检查 ACP 握手。通过后将程序和本地完整性校验值写入数据根的 `runtimes/antigravity/`。再次启动沿用已安装的程序，不跟随上游自动替换。登录与会话保存在 `antigravity/profile/`，备份、恢复与迁移按凭据处理。每个进程使用独立的临时主目录和工具检查配置，通过回环地址连接 Server。

Linux 使用 Landlock，数据卷需要允许执行程序，内核需要支持限制文件截断。macOS 使用 sandbox-exec 限制文件读写。Windows 使用独立的用户目录和应用数据目录，通过系统自带的 PowerShell 运行工具检查，CLI 进程拥有当前用户的文件访问权限。各平台都通过工具授权限制智能体操作。

源码直接运行的 Server 仍使用外部 Docker 引擎。管理员从仓库根目录运行第一条命令准备镜像和账号卷，再到设置页登录。后两条命令供终端操作。Server 需要能执行 Docker CLI，容器需要能通过 `host.docker.internal` 访问 Server 的回环端口。

```bash
bash scripts/antigravity.sh prepare
bash scripts/antigravity.sh login
bash scripts/antigravity.sh usage
```

[准备脚本](../../scripts/antigravity.sh)读取 Google 最新清单，校验 SHA-512，候选镜像通过断网 ACP 握手后才更新 `nxt-agy:local`。[账号管理](src/antigravity/account.ts)通过 `POST /api/antigravity/account` 调用固定的登录、状态、退出和额度命令。网页登录使用 `agy login --no-browser`，授权码通过标准输入提交。授权请求五分钟后过期，服务停止时关闭待授权进程。切换先退出再登录，运行中的回复结束前拒绝切换。外部 Docker 模式的账号保存在带专用标签的卷 `nxt-agy-profile`，与本机 agy 和下方试验卷分开。同一 Docker 宿主的多个实例分别设置 `NEKRO_ANTIGRAVITY_PROFILE=nxt-agy-profile-<实例名>`，实例名使用小写字母、数字、下划线和连字符。准备、登录和启动 Server 使用相同的值。一个实例的 Antigravity 智能体共用该账号。

- [驱动](src/antigravity/driver.ts)按需启动 agy，每个活跃 Episode 使用独立的 ACP v1 连接和进程，模型探测另用一个连接。各连接共用实例的账号目录，单个连接超时只关闭自己的进程。轮次结束后最多每五分钟检查一次额度。任一组剩余不超过 10%、账号失效或查询失败时提醒管理员。管理接口 `POST /api/antigravity/options` 通过空会话读取模型和思考强度，不提交推理请求。登录状态和模型选项只保存在服务端内存中，五分钟后再次查看时先显示上次结果，再自动查询。服务启动时，已配置 Antigravity 的智能体会并行检查模型和登录状态。手动刷新会重新查询，切换账号、退出或收到认证失败时使缓存失效。保存智能体的模型配置和恢复会话时实时校验。网络或账号异常时不回退到系统登录或 DSH。
- [频道输入](src/antigravity/channel.ts)包含人设、频道指令、笔记、成员、时间、引用、标注和唤醒原因。已授权的图片和音频在单次输入中按内容去重，合计上限 4 MiB。切换到新的 ACP 会话后，交接内容随首次输入带入。跨引擎默认直接交接最近 30 条里的已发送及已接收消息摘录和上次摘要，合计最多 6000 字符。可改用 DSH 整理完整摘要或开启全新会话。全新会话不保存交接原文，清空会话时不交接。
- [工具](src/antigravity/tools.ts)通过回环 HTTP MCP 绑定当前 Episode，按会话轮换凭据。支持发送、结束回应、历史阅读与搜索、文本附件读取、笔记、撤回和戳一戳。`asset_read_text` 按频道授权读取不超过 1 MiB 的 UTF-8 文本。按 Unicode 码点计数，`offset` 从 0 开始，`limit` 默认为 1500，范围 1–1500。用返回的 `nextOffset` 继续读取。[定时任务](src/antigravity/schedule.ts)按智能体权限注册，使用宿主调度器。引擎支持图片时，`asset_inspect_image` 按频道授权读取历史图片，单张最多 4 MiB。agy 拒绝原生文件、命令、网址操作和额外授权请求，仍可联网。
- [宿主工具](src/index.ts)通过 `mountAcpTools` 为每个 Episode 建立独立 Cordis 上下文，只挂载工具运行时和所需服务。用 `list_nxt_tools` 分页查询已挂载工具，指定 `name` 可查宿主工具和频道工具的参数。标有 `direct` 的频道工具直接调用，其余用 `call_nxt_tool` 传入 `name` 和 `args`。默认提供频道上下文、版本和附件管理。AgentRevision 的 `acpHostTools` 默认关闭，打开后挂载已启用的扩展与 MCP 工具，并按各自授权挂载社区文档、语音转写、工作区文件和命令。工具结果单次最多 32000 个字符。引擎支持图片时，扩展可附上最多 6 张有权读取的预览图，单张最多 1 MiB。运行轨迹仅记录文字和图片占位。命令沿用宿主工作区限制，不开放完整文件访问。只传 `command` 时自动补充命令说明。动态创造、编排模式、DSH 内部压缩和备用模型不在 ACP 中执行。
- 网页搜索由 AgentRevision 的 `webSearch` 单独授权。Antigravity 主会话通过 `PreToolUse` 检查 `search_web`，只在运行轨迹展示脱敏搜索词和执行状态。子对话不能搜索。ACP 不挂载 DeepSeek 搜索，也不会自动换用其他搜索服务。DSH 的 `web_search` 使用 DeepSeek，兼容单个 `query` 和标准 `queries` 数组。
- [工具检查线程](src/antigravity/hook-worker.ts)核对主会话的 MCP 调用，轮次结束或取消时同步撤销授权。频道工具在执行前校验所属会话、轮次和授权。检查超时会拒绝调用，并与未授权分开提示。原生工具和子对话由会话驱动检查。
- [原生子对话](src/antigravity/children.ts)由 agy 委派，沿用 AgentRevision 的 `subagents` 开关和频道子对话列表。agy 在 ACP 上报告 `invoke_subagent` 工具调用，调用完成只表示已委派。每个频道进程只读访问[生命周期 Hooks](src/antigravity/child-hooks.ts)，按本会话的 `rootConversationId` 核对归属，以创建回执关联子会话，再处理模型、上下行汇报及 `Stop`。只允许分析子会话向所属主会话汇报，不为它创建独立的频道 MCP 凭据。子对话停止由引擎管理。
- 子对话标题、模型和最终汇报保存在 Core 子对话记录中。ACP 日志库的 `child_activity` 按记录保存脱敏的任务和最近 40 条活动，不读取 agy 的私有会话文件。删除、到期清理和清空频道时一起移除。服务重启不恢复子任务。
- 每轮最多尝试五条不同消息。部分成功或投递不明后停止继续发送。正常结束却缺少必要回执时，最多再请求两次纠正。支持工具执行期间一次原生追加，其他输入在后续轮次处理。实测原请求可先返回 `end_turn`，驱动等追加请求也结束后再结算。[运行时](src/antigravity/projection.ts)在内存中保留近 40 轮的频道输入、工具状态、投递结果和对端报告的上下文占用。详情展示脱敏后的 NXT 输入文本（最多 16000 字符）及工具参数、结果（各最多 4096 字符），不记录 ACP 原始推理。
- [AcpJournal](../../packages/storage-sqlite/src/acp.ts) 独占数据根的 `antigravity/sessions.sqlite`，持久化会话映射和收件箱，与 Core 一起备份和恢复。排队事件按编号从 Core 重建，已提交但未确认的请求标为 `uncertain`，不自动重放。仅当 `session/resume` 明确返回 `-32002` 时按原版本新建会话，更新映射并提醒。其他错误不自动重建或换引擎。账号卷内的登录、历史和日志需要单独管理，NXT 的备份、清除频道历史和删除智能体都不删除 Docker 卷里的记录。

## Antigravity ACP 会话驱动试验

[试验入口](tests/antigravity/lab.ts)与正式 Server 共用驱动。试验只接收合成输入，使用临时数据根、独立登录卷和 FakeAdapterConnection，所有投递都留在测试环境。

### 离线验证

在仓库根目录运行。脚本模拟 ACP 对端，无需 Docker 和账号。离线用例用受控时钟接入[定时任务](tests/antigravity/schedule.ts)，覆盖任务创建、暂停、恢复、频道隔离及到期唤醒。真实 CLI 试验不启动定时任务。

```bash
pnpm exec vitest run apps/server/tests/antigravity
```

### 独立账号和模型选择

真实 CLI 试验需要能通过 `host.docker.internal` 访问本机回环端口的 Docker 环境。先构建工作区依赖。准备脚本使用同一份清单和握手检查，试验镜像为 `nxt-agy-lab:local`。

```bash
bash apps/server/tests/antigravity/prepare.sh
pnpm --filter @nekro-nxt/server acp:trial probe
pnpm --filter @nekro-nxt/server acp:trial login
pnpm --filter @nekro-nxt/server acp:trial check
pnpm --filter @nekro-nxt/server acp:trial options
```

- `probe` 使用断网容器和空白 HOME。预期握手成功，建会话返回 `-32000`。
- `login` 在终端运行 `agy acp --login`。只在该终端粘贴授权码。试验账号、CLI 日志和会话由 Docker 卷 `nxt-agy-lab-profile` 保留，和系统 agy、NXT 的数据与备份分开。
- `check` 在独立卷里用 `agy usage` 检查账号，不发送模型请求。Google 要求验证账号时，只在交互终端显示验证链接。能登录、查询额度或创建会话都不能证明推理可用。
- `options` 创建并关闭一个空会话，打印模型、思考强度和当前值，不提交推理请求。可加 `--model <模型编号>` 和 `--thought-level <强度>`，先切换模型，再根据对端返回的新列表检查思考强度。[配置检查](src/antigravity/model.ts)遇到不支持的值或回读不一致时停止。省略模型时沿用 agy 的选择。

### 真实模型试验

以下三项按需单独运行，都会消耗试验账号额度。遇到明确的登录、账号资格、地区或许可错误会在推理前停止。额度查询超时或结果不明时仍会尝试推理。ACP 请求数不代表计费次数。

```bash
pnpm --filter @nekro-nxt/server acp:trial live
pnpm --filter @nekro-nxt/server acp:trial group
pnpm --filter @nekro-nxt/server acp:trial scenario
pnpm --filter @nekro-nxt/server acp:trial children
```

- `live` 在内存 SQLite 上向同一会话提交两次输入。每轮都要正确回复随机口令，且只有一条测试投递和对应的出站历史。结果包含每轮耗时 `elapsedMs` 和按调用 ID 去重的工具失败数 `failedTools`。
- `group` 提交一次输入，随机口令只保存在文本附件里。验收检查实际投递是否引用了原消息、提及正确成员并写出附件里的口令。
- `live` 和 `group` 接受与 `options` 相同的模型参数。默认关闭额外纠正请求。加 `--correct` 后，在应答轮次正常结束却缺少通信回执时，最多追加两次纠正请求。投递状态未知时不重试。
- `children` 在隔离试验卷中真实调用模型，要求一个原生子对话完成验算，核对汇报、结束状态和唯一的虚构频道投递。可用 `--model` 和 `--thought-level` 选择模型与思考强度。
- [`scenario`](tests/antigravity/scenario.ts) 完整运行提交五次 `session/prompt`。两个虚构频道同时等待观测工具。一个追加更正后只发一条，另一个停止且保留排队消息。随后重建 agy 容器和同一测试进程中的 NXT 运行时，通过 `session/resume` 恢复两条会话并轮换 MCP 凭据。收到新问题后，第二个频道按顺序处理积压消息和追问。两轮都要发回本频道的新代号。

并发试验把 Core 数据和[驱动收件箱](../../packages/storage-sqlite/src/acp.ts)分开写入临时 SQLite 文件，试验退出时清理。恢复时从频道事实和已保存的标注、唤醒原因及回应义务重建排队输入，已提交但结果不明的输入标记为 `uncertain`，不自动重放。远端确认会话丢失时换用新会话，保留排队输入。离线测试另用数据库快照模拟出站已提交、ACP 尚未返回的中断窗口。

容器只读挂载临时权限文件，按 [agy 权限规则](https://antigravity.google/docs/permissions/?tab=cli) 按试验清单放行频道工具。`scenario` 额外放行只返回虚构编号的 `read_observation`。权限文件拒绝命令、文件和网址操作，客户端拒绝额外授权请求。容器仍可联网，试验没有验证真实频道所需的完整隔离。

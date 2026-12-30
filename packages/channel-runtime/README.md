# Channel Runtime

该包拥有 Channel Event 提交后的触发、Episode、Admission 和 Outbox 状态机。Channel 事实仍由 Core Repository 拥有；DSH Session 通过 `AgentSessionDriver` 接入，聊天平台通过 Adapter SDK 接入，两边都不能直接改写 Runtime 状态。

M2 已交付按 `(channelId, agentId)` 串行的 lane、工具期间普通消息注入、恢复扫描、显式停止、上下文清空、主动交接、必要 rollover 和 handoff。单纯上下文压力仍使用 DSH 原 Session 压缩；发送提交后结果不确定的物理投递恢复为 `unknown`，不盲目重发。未来积压策略继续扩展同一 Admission 状态机，不另建第二套消息队列。

频道会话启动最多等待 90 秒。超时后中止创建，尚未激活的 Episode 记为 failed（unrecoverable-session），迟到的会话只做清理。已经激活的会话恢复超时时保留原记录，在旧启动任务结束前不重复打开同一会话。恢复单个频道出错时，记录频道和原因，在「需要关注」中提示，下次唤醒优先核对尚未完成的 Admission。全局存储检查和出站恢复仍需成功。

运行期间，普通消息只在驱动允许插入时收录。Antigravity 用 `canInjectContext` 检查当前轮能否接收补充消息。未能插入的普通消息保留在频道历史中，等下次真正触发时一起收录。已进入 ACP 收件箱的补充消息也不单独启动请求。排队的同一发起人连续请求可以合并，全部收录在同一事务中标记为已提交，停止后的新唤醒、定时任务和不同发起人分开处理。

新会话创建失败时，已提交的入站消息保留在频道历史中。下次触发回复或服务恢复时，在同一频道和智能体的串行队列内继续已提交的交接，先核对已有 Admission，再合并尚未收录的消息。会话暂时不可用不会触发平台重连。

闲置换会话同时检查时间间隔与 `AgentSessionDriver.shouldCompactIdleSession()`；宿主按当前配置和上下文占用决定是否需要整理，未提供判断或无法测量时继续原会话。手动换会话与不兼容配置交接独立执行。用户设置见[选模型与控制花费](../../docs/site/models/choosing.md#压缩对话太长时怎么办)。

`stopCurrentTurn(channelId, expectedEpisodeId?)` 在频道 lane 内执行管理员停止：没有 Binding、活动 Episode 或运行中的 Session 时返回 `idle`；预期 Episode 已被替换时抛出 `ChannelStopConflictError`；否则先把 Episode 结束原因记为 `cancelled`，再由 `AgentSessionDriver.interruptTurn()` 中断当前轮次并保留收件箱。Episode、Admission 与 Session 都继续存在，下一条入站正常准入。`listPendingContext()` 通过 `AgentSessionDriver.listPendingAdmissions()` 读取 Session 收件箱里尚未被模型看到的频道收录。投递处理由 `assertOutboundDispatchable()`、`redispatchOutbound()` 和 `publishOutboundFact()` 提供，重置投递状态的事务属于 Core Repository。

Handoff 的摘要来源由 `listEpisodeHistory()` 限定为旧 Episode 已完成 Admission 和自身 Outbound；上一份 handoff 作为独立派生输入，新 Session 的最近原文同样只取旧 Episode 已准入的频道事实，不能跨过更早的清空边界。摘要驱动失败由 Runtime 生成确定性 fallback，不能阻断 rollover。`resetEpisode(id, 'clear')` 先取消当前模型与工具，再以 `context-cleared` 关闭 Episode，不创建 handoff；下一条触发消息创建干净 Episode。`resetEpisode(id, 'compact')` 同样先取消当前运行，再从旧 Episode 的 durable history 生成 handoff，以 `context-compacted` 关闭旧 Episode 并立即激活新 Episode。两种操作都在 `(channelId, agentId)` lane 内取消根 Session 及可继续后代，不等待当前 Turn 自然结束；`compact` 使用独立摘要请求，不复用或等待旧 Agent Loop。取消顺序见 [DSH 子智能体边界](../../docs/decisions/implemented/2026-08-18-DSH-0.1.1群聊能力组合.md#子智能体边界)。两种操作均不创建、修改或删除 Channel Event，也不撤销已完成的外部工具副作用；历史仍可由主动查询工具读取。

`ChannelHistoryEntry` 对入站和出站统一携带 `logicalMessageId`；精确查询始终要求 `channelId + logicalMessageId`，不提供跨频道回退。Channel Event ID 继续属于 Admission、恢复和审计来源，不作为模型引用消息的身份。

Admission 的 `triggerEventId` 保存实际唤醒这次准入的 Channel Event，必须属于该 Admission 的事件列表；恢复时原样交给 `AgentSessionDriver.admit()`，不能从批次末尾或 Episode 游标推断。`AgentSessionDriver.admissionMode()` 可按宿主当前轮次选择准入方式；未提供时，运行中注入、空闲时另开一轮。Server 的可信频道轮次继续注入，后台通知或来源未知的轮次把新频道消息排入下一轮，不取消当前工具。准入方式与触发事件写入公开 DSH 消息来源，用本轮首步的来源固定发起人，后续注入不替换；首步同时收到后台通知与唯一频道 followup 时保留该频道发起人。旧 Admission 或缺少可信来源的轮次保持未知，管理员专属扩展请求拒绝未知发起人。已有扩展开发任务在可信后台续轮中追加候选时保留该任务的持久发起事件；新任务仍需要可信频道发起事件。事件被入站钩子隐藏时仍可保存触发身份，上下文不回显其正文。

Binding 的替换、清除和频道删除先按 `channelId` 串行，并在锁内重读当前 Binding，再进入实际 `(channelId, agentId)` lane。并发换绑因此总会停止提交时真正的前任 Session，不会留下已失去 Binding 的活动 Episode。`deleteChannel(channelId)` 在同一转换边界内先以 `channel-deleted` 取消 DSH Session、关闭 Episode，再清除 Binding 并写 Channel tombstone；不生成 handoff，也不删除频道事实、出站、资源引用或 DSH 历史。

Binding 的普通 `triggerPolicy` 只控制普通消息。频道活动先读取 Binding 的布尔覆盖，key 缺失时读取具体 Connection 的默认值；最终为开启且当前 Adapter Descriptor 仍声明其可触发、匹配 Channel kind、Runtime 能力可用时才创建 Admission，`observe-only` 永远不触发。Connection 活动不进入本包。归档或删除 Connection 前使用 `suspendChannel()` 停止 Episode，但归档不会清除 Binding。处理中反馈只有 Descriptor 与 Runtime 都支持当前 Channel kind 时启用；每次开始处理时只回应首条符合条件的触发消息；处理中注入的新消息不再重复回应，即使平台已随回复消耗该回应，也要等本轮空闲后才能为下一轮创建。耐久 Lease 使用 Connection 命名空间，平台调用前持久化，Session 空闲或重启恢复后清理。`ProcessingFeedback` 独立持有租约、清理任务、重试计时器与持久化队列；关闭时取消延迟重试，等待已开始的清理任务完成，未能清理的租约保留到下次恢复。

Channel Runtime 在每次调用 `AgentSessionDriver.admit()` 时，根据当前 Binding 和该批 Channel Event 计算瞬时 `replyRequired`：任一事件满足 `isTriggered(binding, event)` 即为 `true`。该值只交给当前 Host 进程维护回应守卫，不增加 `AdmissionRecord` 字段，也不写 Core/Runtime SQLite。pending/claimed Admission 恢复时使用当前 Binding 和持久 Channel Event 重新计算；已经写入 DSH Session 的旧消息不会携带或恢复这项标记。回应义务的发送、显式结束、纠正预算和运行投影契约见[消息内容与投递协议](../../docs/03-消息内容与投递协议.md)。

撤回与戳一戳使用耐久 Interaction Intent。提交平台前依次保存 `planned` 和 `sending`，写入后结果不明时保存 `unknown` 且不自动重试；`clientRequestId` 在智能体、频道范围内去重。撤回只允许同一智能体在当前频道的成功物理投递，戳一戳只允许当前频道成员并执行 30 秒成员冷却和每频道每分钟三次限制。

平台动作与原始接口透传沿用同一耐久意图：`invokeChannelPlatformAction` 和 `invokeChannelRawApi` 只作用于 Episode 的当前频道，意图类型分别为 `platform-action` 与 `raw-api`，`targetId` 为动作名或接口名并保存参数；按 `clientRequestId` 去重，结果不明记为 `unknown` 不重试；平台动作每频道每分钟最多 10 次，原始透传最多 20 次。Adapter 未实现时抛出可读错误；平台返回值放在结果的 `value` 中。

可选的 `sanitizeInbound` 在入站事件提交前改写它，提交、Hook、触发判定和 Admission 都只看到改写后的事件；Server 用它在入库前隐藏已登记的凭据。

可选的 `inboundHooks`（`InboundHookGate`）在入站事实提交之后、创建 Admission 之前对每个覆盖到的绑定求一次决定：`suppress` 不触发、`force` 在非 `observe-only` 绑定上强制触发、`hidden` 让事件不进入交给 Session 的事件列表、`annotation` 随对应事件交给 Session。决定由网关持久保存；触发判定、`replyRequired` 和恢复都只读取已保存的决定，崩溃导致未决定的积压在恢复时补做一次。被隐藏的事件仍随后续可见事件推进 Admission 游标，但不会单独形成 Admission。`fireExtensionJob` 把到期的定时任务以 `kind: 'control'`、`facts.extensionJob` 的事实写入频道，去重键为任务 ID 与计划时间，因此重复触发同一时刻不会产生第二条事实；它在非 `observe-only` 绑定上唤醒智能体，但不计入 `replyRequired`。

响应时机（[响应时机与智能响应](../../docs/decisions/accepted/2026-10-31-响应时机与智能响应.md)）由 `#route` 统一决定，状态在内存中的 `ResponseTiming` 里，重启后不保留。`requestWaitForMore` 让智能体等这一轮最后一位发言的成员安静若干秒：等待期间他的消息只重新计时，不开新的一轮；到点以 `kind: 'control'`、`facts.responseWait` 的事实写入频道并开启必须回复的一轮，这一轮不能再等待。`smart` 的强信号同 `mentioned-or-replied`；名字、别名和注意力窗口只唤醒、不计入 `replyRequired`，随 `wakeNote` 交给 Session；防抖按发言人合并连发，同一人的普通消息并入正在合并的一批。计时器可由 `timers` 选项替换。

`ChannelInteractions` 独立持有撤回与戳一戳的耐久意图、连接恢复及持久化队列。同一频道的交互按顺序检查和提交，重复请求返回已提交结果；不同频道可以并行。首次连接读取合并为单次请求，读取失败不会把连接误记为已恢复。

`ChannelDelivery` 负责投递计划、平台回执提交和未完成投递恢复；`ChannelRuntime` 保留会话推进、Binding 变更和管理员消息协调。发送开始后缺少确认回执的投递仍恢复为结果未知，不自动重发。

Host 启动时可传入 `deferAdmission: true`：入站仍提交 Core 并发布消息事实，但不创建 Episode、不启动反馈、不恢复 Admission 或投递。完成所有恢复检查后调用 `openAdmission()`，先接续持久 Episode / Admission / Outbound，再按当前绑定扫描可接入的积压；持久 Repository 负责应用升级的入站截止点。`canAdmitAgent(agentId)` 可跳过模型或运行配置不兼容的智能体，跳过时不产生失败 Episode。修复后可再次调用 `openAdmission()`，只重试此前跳过的 Session 和积压，不重做正在投递的 Outbound 恢复。并发开启合并；扫描使用固定事件批次，避免扫描期间收到的新消息被重复接入。默认不延迟，保留现有独立 Runtime 用法。

`dispose()` 先同步关闭接入门禁，禁止重开，然后等待当前绑定操作、lane 与反馈清理完成；它不隐式取消工具，DSH Session 的最终关闭仍由 Host 所有者执行。Admission 的 `cancelled` 是升级重置的保留事实终态，不能再次认领或写入 Session。

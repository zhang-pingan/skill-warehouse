# 验证

## 评测集与质量基线

[评测说明](../test/evaluation/README.md)统一维护评测文档、纯合成来源、金标准、生产检索评分器、隔离模型探针及基线结果。`npm run test:evaluation` 已接入插件检查，验证分组、精确引文、评分分母与生产查询的候选/有效期/冷热正文行为。原生模型测量使用独立 profile 中的真实主会话和 worker，不向日常记忆库、主会话、微信或已有用户 worker 写入测试数据。流程故障先修复，再冻结受影响测量；模型质量与性能失败完整保留。

## 插件检查

在 `personal-agent-core` 目录运行：

```sh
npm run check
```

运行 `node --test test/evaluation/association-*.test.js test/evaluation/model-tool-output.test.js` 检查模型文本、直接与关联记忆、独立分页、多引号点名、双选、截断时的全范围核验、共享消息的独立窗口、两次截取后的互补词、补充名称和原文归属、输入与输出边界、补读请求及派发阻断。实际注册工具、会话回放和真实模型成对测量由[评测目录](../test/evaluation/README.md#模型结果与任务关联)维护。字符降幅只描述序列化文本，不能代替端到端用量或质量验证。

运行 `node --test test/evaluation/ledger-task-relevance.test.js` 验证严格账本搜索、执行候选排序与分页、关联模型最终输入、无模型决策和截断保护。使用原始 50 个历史任务和 50 个账本任务，逐项还原两档预算下的共享匹配说明，核对完整首条命中、150 个证据 ID、理由、充分性及输入输出预检。见[关联预算对照](../test/evaluation/docs/ledger-task-relevance.md#关联输入预算返修)和[账本查询性能](../test/evaluation/docs/ledger-task-relevance.md#隔离验收结果)。

项目、来源与证据范围的正式隔离回归：

```sh
node --test test/query-scope.test.js test/execution-scope.test.js test/execution-flow.test.js
node --test test/evaluation/raw-partial-recall.test.js test/task-model-review.test.js
```

测试使用临时 SQLite、模拟关联模型与原生适配器，不依赖临时验收脚本或真实用户数据。覆盖无筛选、单维及联合筛选、空项目与不存在项目、共享实体/别名/记忆/关系、同一证据共同满足条件、脱敏与撤回、冷热原文、详情各 ID 和相邻消息、先过滤再分页、范围覆盖统计、执行来源、显式身份组合、文本与近期候选、名称唯一性核验、发现后及工作区准备后的绑定变化。错误范围核对 Task、Execution、Outbox、来源和模拟调用未新增；合法跨目录续接核对原 Task 项目及原生会话。已确认 resume 后绑定变化则保留该控制记录并拒绝后续 turn。

分叉用例通过插件执行入口模拟原会话恢复、分叉、子会话收单与完成，核对账本与文本续接使用子会话，显式历史定位使用原会话。移动原会话登记目录后，跨项目请求没有新增业务记录或原生调用。分页用例分别把冲突项排在合法项之前与之后，比较查询线程、`route` 和 `execute`，同时核对有效同名竞争、非首页保护及模拟正文投递。

`test/execution-scope.test.js` 的生命周期用例通过 `execute`、模拟 `turn/completed`、逐条 `record_acceptance` 和 `transition_task` 完成两代交接。每轮结束后重新按返回的 `taskId` 核对执行会话，另查历史目标、原生会话和文本。覆盖历史绑定先建立、原生绑定先建立、双绑定交接、独立工作共享会话、消息归属冲突、分叉后交接、旧任务重试和相同请求回读。事务内注入冲突时核对 Task、绑定、执行关联、Execution 和 Outbox 全部回滚，模拟适配器只收到预检读取。

并发用例在两次原生读取、恢复回执、Outbox 领取和 DSH 解析会话时改变绑定，分别核对未提交、控制审计、占用、租约、同请求回读与对账。实体用例覆盖双向关系、错误来源、失效引文、主体和对象引用、未归属消息及分页。原文回归分别断言项目不存在、空项目、当前项目无命中和其他项目命中。

执行请求去重专项使用隔离合成账本与模拟适配器，不调用模型或派发真实 worker：

```sh
node --test test/execution-request.test.js test/execution-admission.test.js test/execution-lifecycle.test.js test/codex-recovery.test.js test/codex-order.test.js test/execution-request-upgrade.test.js test/memory-initialization.test.js test/runtime-settings.test.js test/worker-workspace.test.js test/workspace-baseline.test.js test/adapter.test.js test/execution-flow.test.js test/execution-pagination.test.js test/service.test.js test/ledger.test.js test/query-reader.test.js
```

该专项核对并发、完成与重启后的原结果回读，权重和分页的规范化、登记前校验、两代旧指纹兼容，以及 Task、Execution、Outbox、请求记录和模拟派发次数。通过截获真实查询线程的 `postMessage` 核对有效查询参数、当前设置与检索开关，覆盖上限增减、开关双向变化、未执行请求的失败重试及已有执行的回读。受控异步屏障在 Internal、DSH 和 Codex 的目录预检期间切换配置，并核对项目、baseline、lease、Task 关联、Execution、Outbox 与模拟适配器均未发生无效变化；恢复配置并重启后还验证原目标唯一，原或新请求 ID 均可重试。独立 SQLite 连接用例覆盖相同请求回读、相同 ID 参数冲突、不同 ID 竞争目标时保留忙碌保护，以及运行中、完成和失败执行的状态回读。持久化检查还覆盖旧请求升级标记、登记删除或篡改、重复登记、标记写入失败的事务回滚，以及同服务和独立连接的首次绑定竞争。它属于普通程序正确性回归，不参与检索优化实验或基线测量。

`codex-order.test.js` 使用原生适配器和模拟传输，覆盖新建、续接、分叉及已就绪 Thread 的 RPC 回复和通知顺序。通过运行时设置切换 Inbox 自动重试，检查定向投影、历史与其他实例隔离、重试计数、重复结果交付和真实写入失败后的手动恢复。工作区检查期间用 Promise 屏障触发同一连接的重复运行观测、订阅失败、通知和连接代次变化，核对过期核验拒绝、同目录写冲突、重新核验及重启回读。

`codex-recovery.test.js` 在隔离账本上使用原生适配器和模拟传输，核对回复丢失、提前通知、同次发送的 Turn 身份冲突、超时、断连、重连后旧连接迟到的读取结果、重复投影和结果写入回滚。测试检查原生方法次数、精确身份、受理来源、执行终态、待验收证据、Outbox、租约、审批、占用和初始化资格。独立子进程覆盖发送中、运行中、等待输入和等待审批时退出，独立连接和 Promise 屏障覆盖存活实例接管、通知与原生读取竞争、人工核验期间状态变化及重复核验。重启用例同时核对历史矛盾记录及证据不匹配时保留的保护。

`execution-lifecycle.test.js` 通过独立数据库连接、适配器事件和 Promise 屏障核对初始化与新请求互斥、备份完整性、同实例与跨实例撤权、审批和收件箱隔离。子进程在初始化、领取前、发送中和等待审批时通过 IPC 通知父进程，父进程只终止本次创建的子进程。测试核对派发次数、执行身份、请求阶段、目标占用及写租约，并检查历史控制操作的合法取消、人工对账和重复启动。

`execution-admission.test.js` 使用真实候选查询线程、独立 SQLite 连接与受控屏障，覆盖 Thread 新建、恢复、分叉、输入发送和 steer。逐阶段检查相同请求的进度及真实操作回读、不同请求在 Task/Session/历史来源各入口的占用，并核对实际 Thread 和 objective。快照用例比较项目、位置、别名、Task、来源、会话、baseline、租约和派发次数，覆盖既有名称、新目录、开关变化、取消、读取失败、最终事务失败及并发合法项目更新；仅允许保留有请求归属的已释放审计租约。子进程经 IPC 屏障后实际终止，验证准备失败可重试、控制成功但无任务的请求不误报成功及 operator 恢复；另核对存活所有者不被新实例或时间经过接管、失效令牌不能继续提交。`execution-request-upgrade.test.js` 覆盖 1 至 5 的合成旧库升级到 6、重复打开、历史控制记录不改写，以及故障注入后的事务回滚和再次升级。新增文件均通过现有 `test/*.test.js` 自动进入 `npm run check`，不纳入检索实验。

`npm run check` 检查入口语法，并运行导入、会话任务、提炼、查询、存储、设置、worker、审批和恢复测试。任务模型覆盖非连续与共享归属、完整发布、版本竞态、活动时间空隙、原文范围、空结果、实体单独输出、发布失败、冷热原文读取、索引重建、备份、删除排除和失败游标分页。`test/task-model-review.test.js` 进一步覆盖模型伪造确认状态、提炼准备失败、状态版本更新、删除期间的旧分析回写、未归属原文的筛选和分页、新上下文重新判断 unresolved、跨页图关系、标点查询，以及 Codex 写入失败后的游标恢复。队列测试验证已耗尽重试的旧作业不阻塞其他批次、本轮新失败及时停止、处理数量累加、过时结果不污染新版本错误，非法任务合并修正后保留原任务 ID 和来源，以及删除任务后剩余消息不会受旧重试上限阻塞。无效 JSON 测试通过实际分析解析与运行记录验证当前块恢复、已验证块复用和达到上限时无部分写入。Canvas 测试覆盖默认节点/关系、局部放大、曲线路径命中、节点和关系取消选中、运动暂停、拖动与资源清理；详情测试覆盖取消后的旧响应拒绝回写和任务关联只读说明；模拟 Canvas 不能代替实际页面检查。

```sh
node test/history.perf.js
```

性能基准使用合成历史，测量导入耗时和事件循环间隙，不包含模型或网络延迟，也不承诺真实数据的固定性能。

归属恢复测试使用四条输入消息与遗漏一条的模型响应，核对诊断中的缺失 ID、重试上限、无效草稿不改变先前状态，以及修正后一次发布完整归属。真实 Harness 探针同时核对失败记录和恢复结果。精确引用检查覆盖记忆与实体，保留标点、空白和 Markdown 差异，不通过改写原文放宽校验。别名恢复测试覆盖无来源别名在当前分块重试、有效分块复用，以及提炼先于未分析会话执行；字段测试覆盖重复规范名、未声明实体引用和无效记录字段。

Codex 开关联动回归使用 `node --test test/codex-enablement.test.js`，覆盖实验能力默认开启但 worker 默认关闭、显式配置与环境变量优先级、已保存开启状态的权限修复、初始化不连接、开关与权限原子提交、失败回退、允许 preset 下的关闭回退、无可用回退时保持原设置、并发连接合并、错误保留与重试、关闭期间连接排空，以及活动任务和模型越权保护。`test/adapter.test.js` 的 UDS 服务按握手能力校验 `runtimeWorkspaceRoots`，验证默认配置能创建会话且未授权的写操作仍被拒绝；同时覆盖 malformed RPC envelope 不抛出、不写入 Inbox、不触发通知或审批，非法响应不会结算 pending 请求，Inbox 写入失败会阻止分发，以及远端 method 不能触发本地生命周期事件。连接与执行使用隔离适配器和临时数据，不向日常 Codex 会话发送任务。

检索性能回归由 `test/evaluation/retrieval-performance.test.js` 检查单次全文扫描、共享消息计数、前五条片段顺序、补充分页、归档错误与修改后的新请求。`query-thread-equivalence.js` 对比同步业务视图与真实线程的完整响应；`retrieval-equivalence.js` 对冻结源码验证检索语义。`test/query-reader.test.js` 和 `test/evaluation/query-thread.test.js` 验证队列上限、启动与排队超时、取消、异常退出、终止失败、只读连接、快照一致性与写后可见性；初始化测试验证清空前关闭连接，回收失败不清库或重开连接。规模、Host 响应性、资源和真实 Harness 工具测量统一见[B0 性能基线](../test/evaluation/README.md#b0-性能基线)。字符匹配用例核对规范化索引、完整词边界和原始引文。R-011 的隔离回放另核对旧账本和旧备份升级。

有原文支持的实体别名使用同一份合成账本做成对回放，覆盖全局和项目范围、冷热正文、同名实体、失效来源、完整词边界和分页。五万条历史的规模语料另外包含 5,625 个别名，并通过隔离 Harness 的注册工具核验召回。见[别名召回验证](../test/evaluation/docs/retrieval-validation.md#r-012--用已有别名查找关联记忆)。

记忆召回的确定性检查覆盖强弱词权重、保守主题提取、状态只控制资格、任务关联的支持来源、最佳引用与任务路径一致性、直接组优先、去重和合并分页。返回说明区分记忆自身、支持引用及任务命中，直接结果未读完时关联存在性可以为未知；损坏归档不降级为空结果。成对合成语料验证首批召回和排名，三档规模核对性能，真实隔离 Harness 注册工具读取关联原文并翻页。测量及适用范围见 [R-021](../test/evaluation/docs/retrieval-validation.md#r-021-直接记忆相关性与任务关联召回)。

`test/evaluation/history-relevance.test.js` 核对整段查询相等与短语分级、单条原文局部覆盖和距离、单词局部覆盖不获距离奖励、全角及大小写、保守主题提取、真实候选分页、最近活动排序、元数据读取不扫原文，以及全量任务覆盖和五条预览的差异。任务证据引用可通过 `memory_get` 展开，遮蔽后不继续声明命中；关联模型失败保留有界线索并阻止派发。`history-relevance-run.js` 固定串行排序与主题样本，`history-relevance-model.js` 测量真实关联和有预算的后续取证；`history-relevance-scale.js` 与 `history-relevance-long-task.js` 分别核对三档查询资源及长任务扫描。`run-history-relevance-profile.js` 通过隔离 Web profile 的注册工具检查搜索、记忆历史组和 route/execute 阻塞说明。

历史任务主题检索使用合成账本核对旧任务的首批召回、严格结果优先、跨页顺序、范围筛选和原文取证。两种工具均通过隔离 Harness 的注册入口验证。见[主题召回验证](../test/evaluation/docs/retrieval-validation.md#r-013-历史任务主题兜底)。

`test/evaluation/query-weights.test.js` 核对调用者查询词权重的规范化与错误、缺省等权、排序位置、跨消息累加、任务归属与遮蔽、三个只读入口和 route/execute 的分页保护。`query-weight-run.js` 将人工权重的确定性排名与 `query-weight-model.js` 的真实模型自主赋权分开验证。`query-weight-scale.js` 使用固定数量的独立 AB/BA 进程测量三档资源；`run-query-weight-profile.js` 经隔离 Harness 的实际注册工具读取加权历史及原文。模型脚本保留供应端全部用量和首次输入的实际参数定义，不能把人工权重或重复模板的结果当作完整主会话质量保证。

`test/evaluation/memory-query-weights.test.js` 随默认检查验证直接记忆赋权的排序层级、缺省响应、跨字段去重、关联组隔离、分页、扫描上界和来源资格。实际注册工具核对纯记忆及含历史查询、详情和来源读取。成对结果、资源保护失败项及用户授权应用记录见 [R-024](../test/evaluation/docs/retrieval-validation.md#r-024-直接记忆的查询词重要性排序)。

## Harness 集成探针

`test/harness/probe.js` 和 `test/harness/expected.json` 用于 keyless Harness 集成检查。探针使用实际 Agent loop、Session、工具派发和 DSH spawn provider，通过 `pnpm dsh web` 的受支持启动方式加载测试 overlay；它不属于插件 bundle。运行器提供独立的 `DSH_REVIEW_CHECKOUT`、`DSH_REVIEW_ROOT` 和 `DSH_HOME=$DSH_REVIEW_ROOT/harness-home`，并装载插件和 probe overlay 后调用认证 endpoint。插件数据目录与 Codex 目录也放在该临时根目录内；探针在缺少独立 DSH home 时拒绝启动，避免测试会话或设置进入日常环境。

集成探针验证 Harness 装配、受管 internal 执行、DSH worker、记忆提炼运行记录和数据投影，验证实际模型通道返回的候选完成来源校验、人工确认后可召回且无关词查询不命中，并检查提炼子会话的原生身份及协调会话没有 turn。夹具预置与模型规范名相撞的其他实体别名，核对提炼仍绑定正确实体；普通经历与会话任务的提炼都先返回删去反引号的无效引用，再依据重试诊断返回精确引用，确认失败与成功均有执行记录，任务版本只在成功后标记完成。任务归属与提炼各先返回未闭合 JSON，再按格式诊断返回有效输出，核对失败与成功记录及最终任务版本。提炼夹具额外返回实体确认状态，核对 Host 仍保存候选；补充检索夹具核对未归属来源的会话筛选和分页。独立批次夹具使用真实模型通道验证旧失败作业不阻塞两个有效任务、非法整合经过诊断后保留已发布 ID，过时提炼留下失败日志但不修改新版本错误，以及删除任务后剩余消息可继续归属。历史检索验证空任务账本不影响历史搜索，并确认原文命中归组到稳定会话任务，再读取对应来源。探针还初始化自己独立的记忆库，核对任务、经历和图谱清空、配置及主会话绑定保留，并确认原生分析与 worker 日志仍存在。它不验证付费模型语义质量、真实 Codex 写操作或用户当前 Desktop 实例。报告运行结果时应指出实际加载的插件路径和 profile。

## 执行选择与续接

`node --test test/execution-pagination.test.js test/execution-flow.test.js` 使用隔离合成历史和模拟模型、原生适配器验证分页及正常续接。分页回归覆盖 route/execute、关闭语义关联与 0.99 模拟置信度、跨首页末页同名、直接非零 offset、非首页无匹配或空页、完整首页、首批单名称全范围核验、显式任务 ID 和明确新建；阻断时核对任务、执行、outbox、来源关联及模拟派发均未新增。带权与等权查询分别按 50 条和 17 条翻页，核对原始候选 ID 与顺序等于同条件完整查询，保留项目与来源筛选、正确终止，并排除执行设置透传。这些普通回归不调用真实模型或 worker，也不读写日常数据。

同一 Codex 会话的多任务用例核对完整首页澄清、截断首页和非首页阻断，以及越界页的原生会话兜底不能绕过检查；同时保留显式 `sessionTaskId`、未导入历史的原生会话和单任务完整首页续接。route 和 execute 在阻断或澄清时均验证没有任务、执行或来源关联写入，也没有原生适配器调用。

项目关联回归核对 DSH/Codex 新任务在指定新目录派发、历史来源保留，以及显式项目冲突不留下新 Task。`test/evaluation/check-tool-output.js CHECKOUT NEW_OUTPUT_DIRECTORY` 通过真实 Harness 工具执行管线检查对象、空列表和 `null`；旧对象限定作为负向对照，生产返回声明必须接收合法结果。

`test/dsh-startup.test.js` 验证原生名称拒绝后同一 Task 可重试、失败记录不会被恢复成虚假会话、真实缺失会话仍阻塞，以及未知启动保留租约。受理后关联写入失败的用例核对原生终态补回关联与结果；身份冲突不生成证据或完成执行。

在 `test/evaluation/query-thread.test.js` 中验证按任务和证据 ID 同时读取时返回对应原文，覆盖冷热正文、共享证据、同会话的其他任务、跨会话错误归属、待归属、遮蔽和缺失。

`test/execution-flow.test.js` 覆盖历史 Codex 工作在尚无 Task 时保留原 Thread、显式原生身份早于导入、忙碌阻塞、已完成 Task 的关联后续工作、候选覆盖不足、三种默认选择、非法参数组合、旧配置迁移及一次迁移记录。并发测试使用受控屏障核对已有 Task 的首个 worker 和原会话续接均只派发一次；覆盖未知创建无原生身份时阻塞、查询后目标变化、跨调用者请求 ID 隔离和主会话直接执行保留原 worker 关联。语义响应缺少候选或字段无效时拒绝派发；投影测试对比完整重放和检查点后缀恢复。边界用例覆盖显式来源在分页前筛选、冲突 ID 拒绝、历史目标不改投 Task 的其他会话、截断候选不自动决定目标、新建 Codex 会话与新建 Task 解耦、历史分叉关联保留、替代会话创建失败后仍可续接原会话，以及 DSH 元数据写入失败后的事务回滚和租约释放。Codex 与 internal 会话关联写入失败时，执行和 Outbox 一起回滚并释放租约；远端回复后的本地写入失败则保存未知状态，不重发。恢复测试核对 executor Thread、精确 turn 和通知线程身份，缺失回执不使用最新轮次替代；取消创建 Thread 后不启动 turn。冷会话有待处理输入时，检查在恢复 Agent 前阻塞。Codex 终止通知测试验证结果证据与当前 Task/Execution 绑定、多条件待验收、逐项完成、重复终止不覆盖已通过结果，以及旧终止证据可以直接读取而历史消息 ID 仍被拒绝。通知测试验证有界批次越过未结束任务、多子会话回执经检查点恢复后不重复通知、空闲不获取主会话、旧绑定的未知交付不转投新主会话，以及未知通知不阻塞后续结果。主会话清理测试验证获取会话期间开始清理会延后未发送通知，已提交的结果则先落盘再归档。

`/api/personal-agent-flow-probe` 使用 `test/harness/flow-probe.js` 和 `flow-expected.json`，在真实 Harness Agent loop 中验证释放后的同树子会话按原 ID 续接、普通 DSH 会话保留原 PTC 模式、其他代理树拒绝接管、重复请求去重、多个子会话通知均保留且结果仅交付一次、已有 worker 的 Task 在主会话直接执行时保留原执行关联且不新增子会话，以及验收保持待核实。续接子会话使用原生结果通知，普通会话及同步返回之外的结果使用插件持久通知。测试模型为确定性夹具；Codex 分支通过协议适配测试验证，没有向用户真实 Thread 发送测试任务。

目录回归覆盖活跃与冷恢复的普通会话和子会话、只读位置记录、无效目录拒绝、切换失败时的租约和临时监听器释放，以及准备期间目录变化时不恢复旧目录。真实 flow probe 从主会话目录 A 创建目录 B 的 worker，确认会话头仍为 A 时可在 B 续接；再将同一冷子会话切换到 C 并恢复续接。普通会话连续变更 C、D 后沿用 D。探针同时核对原 Session ID、Task 项目归属、历史执行位置，以及 C 上的 baseline 和写租约。

Codex 目录回归覆盖旧目录已经不存在时指定新目录仍续接同一 Thread、文件路径和不存在的目标目录在恢复前拒绝、Execution 与租约及 baseline 位置一致、原生响应中的当前目录不同、显式目录切换、Task 项目归属保留和每次执行位置。分叉测试核对完整根目录、已完成边界、延后目标执行及来源身份；还覆盖不可直接接收输入、原生错误状态、空会话、关闭后失效、取消目标多义、断线后的租约保护，以及重连订阅期间原 turn 已完成的情况。原生模型探针可用 `input.operationsAudit: true` 验证新建、续接、多根目录分叉、来源历史不变及断线后继续同一 Thread，全部使用独立数据目录。

设置与插件入口测试覆盖后台语言选项校验、跨重启持久化、历史同步与提炼的状态隔离，以及关闭期间已接收操作的排空。

设置页检查默认优先级的三种选择、Codex 开关联动、即时保存、重载后保持、保存失败反馈、键盘操作及窄窗口明暗主题。查看并消除旧规则迁移警告前，先核对所保留的原配置。隔离 profile 的通过结果不代表用户 Desktop 已重新加载插件；实际生效环境单独确认。

## 提炼状态与记录

在隔离的 Web profile 使用 probe 模型，预置可提炼经历和失败作业。定时提炼运行时从「后台状态」暂停自动提炼，核对本轮可完成、后续定时触发停止。再点击「重试失败提炼」，核对失败作业重新入队、提炼立即启动，以及主会话状态与执行记录自动更新。`/api/personal-agent-review-hold` 的 POST/DELETE 可在集成夹具中暂停/释放模型输出，便于检查运行状态；此路由只由测试探针注册。核对普通会话列表不出现提炼记录，日志按钮打开原生子会话，失败前未创建子会话的记录不提供日志按钮，并检查窄屏、明暗主题和退出后的轮询清理。

## 记忆界面

在实际加载本插件的 Harness 私人助理会话中打开记忆，核对桌面左右面板、390px 窄屏抽屉、长详情滚动、查询/空结果/加载更多、节点选择、旋转和缩放、关闭后的焦点恢复，以及人物动画和减少动态效果。原文分页可使用探针隔离库中的 105 条“待归属分页验证”消息：开启原文搜索后首批为 100 条，加载更多得到 105 条不重复记录，前页保留，末页来源能打开详情且无继续加载按钮；再检查窄屏详情可读。真实库缺少实体或关系时，应明确这部分未获得真实数据验证；模拟绘图测试只覆盖数据映射和资源生命周期。

## 微信互通

`node --test test/wechat.test.js` 使用隔离库与 loopback iLink，验证唯一主会话、扫码账号精确匹配、重复输入、最终正文、稳定分段、发送状态、重试预算、互动竞争、严格答案语法、Codex epoch、账号锁、本人身份变更及备份 hold。回归用例还覆盖空闲通道不恢复 Agent、已提交答复补发、归档及缺失会话拒绝、待处理上下文一次去重、超大拉取的断点接收、满队列排空、超容量答复续传、撤回与凭证写入的竞争、主会话初始化持久化失败、混合来源的停止保护、错误状态保留、完整审批范围，以及停止时的互动清理。组合场景核对分段配置变更后的续传、停止指令记录失败、审批决定写入失败、跨实例账号占用、自动身份核验期间持锁、二维码完成和失败后的释放，以及连接前失败不耗尽互动额度。插件入口测试验证初始化失败不遗留 projection，卸载等待延迟注册的 handle 释放。

同一 Harness probe overlay 注册 `/api/personal-agent-wechat-probe`，经有效连接 cookie 调用。`test/harness/wechat-probe.js` 核对微信输入与桌面追问共享原生 Session，重复消息只入站一次，并从真实 Agent loop 调用原生问题及包含完整调用参数的一次性审批，注入决定写入失败后核对原生结果为 unavailable，再与 `wechat-expected.json` 比较。腾讯登录和发送使用夹具，不会发送真实微信。

在真实设置页检查默认关闭、扫码身份状态、账号标识折叠区、共享主会话提示、打开主会话、队列操作、明暗主题、窄窗口和键盘焦点。真机扫码、腾讯资格、互动额度及手机送达需要另行核对，不能由自动化夹具推断。

主会话身份回归检查普通会话记忆写入后的来源消息、原分类和工作区限制；旧角色标记与任务记录不授予助理身份。真实 Harness 探针确认角色命令未注册、主会话选择请求被拒绝、普通会话记忆来源可追溯，且桌面与微信恢复同一会话。设置页检查共享提示与“打开主会话”，不显示候选选择和绑定按钮。

## 主会话维护

`test/wechat.test.js` 覆盖清空前有效历史同步、记忆和授权保留、旧队列隔离、运行与扫码期间拒绝、重复提交、失败恢复、重试复用、卸载等待、标题去重、连续归档编号及空白会话模式恢复。`test/client-main-session-reset.test.js` 覆盖确认、页面关闭后跟踪、提交响应丢失和状态恢复，`test/client-composer.test.js` 验证旧 Conversation 引用释放及迟到 retain 不会重新挂载。

微信集成探针通过真实 Harness 的归档、命名、Session 和 projection 接口清理其隔离主会话，核对旧名称带编号、新名称固定、重复获取不增加事件、空白对话只带一份助理说明、记忆和微信授权及接收游标保留，并确认原生空白视图修改模式后能在接入前恢复标准模式。UI 检查在真实设置页编辑名称、取消及确认清空、加载与结果状态、重开页面、明暗主题和窄容器换行。用户数据清理必须获得明确授权后由该按钮触发，隔离探针不能代替真实数据清理结果。

工作目录策略测试使用 `test/worker-workspace.test.js`、`test/execution-flow.test.js` 和 `test/client-settings.test.js`，覆盖两类 worker 的空白名单和非空白名单、原生有效目录续接、禁止目录不派发、符号链接、默认目录来源、Codex 日期及重名目录分配、创建前拒绝与取消、即时保存和重启后保留设置。真实 flow probe 同时验证 DSH 使用框架默认工作区，及白名单拒绝时不新增原生执行。Codex 默认目录配置通过原生 App Server 只读接口核验，单元夹具不向日常会话派发消息。

`test/evaluation/message-preview-ranking.test.js` 验证任务内完整词和弱片段分级、查询权重、少量命中排序、完整短语与覆盖保护、遮蔽来源、SQLite 二进制 ID 顺序、线程响应及 route/execute 的实际关联输入。`expected/message-previews.json` 固定搜索片段和关联视图，`message-preview-run.js` 对照实际入口，`message-preview-model.js` 记录有预算的真实模型取证，`message-preview-long-task.js` 分别测量长任务搜索和候选发现；结果范围见 [R-025](../test/evaluation/docs/retrieval-validation.md#r-025-任务内消息的强弱词分级与查询词权重排序)。

`raw-relevance.test.js` 核对未归属原文全范围相关性排序、完整短语片段、全量成员与分页、严格及补充名称入围、Unicode/时间/状态/来源筛选、遮蔽与归属变化、单次正文读取和损坏归档；`raw-partial-recall.test.js` 核对至少三词自然语言查询只缺一个完整词时的入围、标识符和双词排除、严格结果优先、解释字段、分页及 route/execute 阻止原文直接成为执行目标。`raw-context-guidance.test.js` 核对未归属原文的 `contextRead` 使用匹配的 `evidenceId` 和项目范围、保留既有 `next`，并验证路由/执行仍被阻止。`raw-date-range-priority.test.js` 核对范围内任务活动、范围外旧匹配、首屏顺序、原有翻页和旧规则有效性控制。R-026 至 R-029 的成对测量与真实模型记录见[检索评测记录](../test/evaluation/docs/retrieval-validation.md#r-026-未归属原文的相关性排序与片段展示)及对应实验章节。

`context-followup.test.js` 验证相邻长原文的可见范围、冷热正文按证据 ID 读取全文、任务及项目范围，以及单条有效来源的引用评分。`context-followup-model.js` 从实际上下文响应开始测量补读；使用隔离 profile、合成数据库及只读工具，不派发 worker。[R-030 登记](../test/evaluation/docs/retrieval-validation.md#r-030-截断相邻原文的全文读取入口)保存预检条件、停止条件及测量范围。

`entity-ranking.test.js` 与 `entity-ranking-guards.test.js` 覆盖实体主名称、有效别名、完整短语、同级时间与 ID 顺序、Unicode、冷热来源、项目和状态筛选、来源遮蔽、超出批次上限以及线程完整响应；`expected/entity-ranking.json` 固定实际返回的首批名称。`entity-ranking-run.js` 对照全量实体集合及其他搜索分组，`entity-ranking-model.js` 测量模型从实际首批结果读取实体详情和支持来源；两个资源脚本测量三档实体量及既有无实体查询。`run-entity-ranking-profile.js` 通过实际注册工具核验搜索、详情和执行阻断。测量条件、门槛与适用范围见 [R-031](../test/evaluation/docs/retrieval-validation.md#r-031-实体名称与已验证别名的相关性排序)。

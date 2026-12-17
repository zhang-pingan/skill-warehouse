---
description: 合成历史评测集、生产检索基线、模型探针及可复现的评分规则。
---

# 历史与记忆评测

此目录用合成资料测量私人助理现有的历史检索、记忆召回和执行目标候选发现。数据和评分工具不属于插件 bundle，不读取日常账本，不向日常主会话或微信派发任务。原生测量使用独立存储中的真实主会话和 worker。后续实验的默认对照和原始 B0 由[基线索引](baselines.json)指定。

## 文档与目录

评测体系的文档、运行代码、语料和结果均由本目录维护；插件功能与运维说明见[插件入口](../../README.md)。

| 入口 | 内容 |
| --- | --- |
| [优化方案](docs/memory-retrieval-context-plan.md) | 基线、前置性能工作及第 2、3 项的执行顺序和应用规则 |
| [基线索引](baselines.json) | 当前对照、原始 B0、Git 源码版本和测量文件 |
| [B0 基线报告](docs/baseline-report.md) | 优化前的指标、测量条件、失败及适用范围 |
| [检索优化验证](docs/retrieval-validation.md) | 第 2 项候选实验、验证和应用记录 |
| [模型可见结果精简与任务关联预算](docs/model-output-and-association-budget.md) | 已核对多引号点名、共享证据窗口、跨消息互补和补充名称。保留历次实测，正式验收未通过，待独立复核 |
| [持久任务账本相关性排序修复方案](docs/ledger-task-relevance.md) | 排序、分页及续接保护已复核，含三档合成账本[实测](docs/ledger-task-relevance.md#隔离验收结果)。[关联输入预算返修](docs/ledger-task-relevance.md#关联输入预算返修)已通过受控响应检查，待独立复核 |
| [任务上下文优化验证](docs/context-validation.md) | 第 3 项候选实验、验证和应用记录 |
| [确认样本设计](docs/confirmation-design.md) | 独立来源族、样本规划和统计规则 |
| [结果目录](results/) | 各批次原始输入、输出、审阅、用量及历史对照的源码存档 |
| [B0 汇总目录](results/b0-complete-2026-11-18/) | 基线完成记录、测量来源和自主执行汇总 |

本目录根部的 JavaScript 与 JSON 文件保存执行、评分、评测自检、语料和机器可读协议；`docs/` 保存评测文档，`results/` 保存冻结证据。方案与逐步验证文档仅在任务进行期间维护；任务结束后将可持续使用的规则并入本说明及对应主题，删除临时方案和记录。

当前检索对照为已应用的 R-031 实体名称相关性排序，R-028 为直接前序对照，原始 B0 用于累计比较。12 个确认名称族的首批实体 Recall@20 和 MRR@20 均由 0 提高到 1，完整集合及其他结果分组不变；8 个名称族各三次的模型取证由 0/24 提高到 21/24，token 减少 30.62%。1k/10k/50k 查询 p95 最大增幅 5.75%，588 项检查及实际注册工具通过，桌面主会话、后台状态和记忆系统已核验。源码身份与完整结果见[基线索引](baselines.json)及[R-031 应用记录](results/r-031-entity-ranking/application.json)。测量限于实体排序和首批取证，不代表完整主会话、自主执行、提炼及恢复生命周期重测。

[R-023 查询词重要性实验](docs/retrieval-validation.md#r-023-历史任务的查询词重要性排序)使用调用模型同一次工具请求提供的 `queryWeights`，通过排序、模型收益与成本、资源和回归门槛，已正式应用。首次任务 IDF 候选因模型成本保护未通过而未应用，补丁及失败结果保留，不能与当前调用者赋权版混用。

[R-024 直接记忆查询词重要性](docs/retrieval-validation.md#r-024-直接记忆的查询词重要性排序)已按用户明确授权应用并更新当前基线。排序及模型专项正向；10k 候选发现 p95 +11.18% 超过 10% 保护门槛的记录保留，未改写为通过。`memory-query-weights.test.js` 随默认检查验证该能力，应用后 535 项通过，实际注册工具与桌面数据读取核验通过。`memory-query-weight-run.js`、`memory-query-weight-model.js`、`memory-query-weight-scale.js` 分别复现排名、真实模型和三档资源，汇总由 `summarize-memory-query-weights.js` 生成；汇总中的原测量判定与用户授权的应用决定分别保存。

检索实验按顺序串行推进。R-025 按用户资源例外授权应用；R-026 至 R-028 通过各自门槛并应用，R-029 与 R-030 预检后停止。R-031 实体名称排序通过全部门槛并应用，当前基线为 R-031。各项从开始时最近实际应用版本比较，完整范围及共用规则见[实验登记](docs/retrieval-validation.md#后续消息证据实验的共用规则)。

| 顺序 | 实验 | 范围与状态 |
| --- | --- | --- |
| 1 | [R-025 任务内消息的强弱词分级与查询词权重排序](docs/retrieval-validation.md#r-025-任务内消息的强弱词分级与查询词权重排序) | 已按用户本次授权应用，资源失败保留；基线更新为 R-025 |
| 2 | [R-026 未归属原文的相关性排序与片段展示](docs/retrieval-validation.md#r-026-未归属原文的相关性排序与片段展示) | 已通过门槛并应用，原文成员/总数保持；当前基线为 R-026 |
| 3 | [R-027 未归属原文的部分匹配召回](docs/retrieval-validation.md#r-027-未归属原文的部分匹配召回) | 12 个确认来源族 MRR@5 0 → 0.833，通过门槛并应用；R-028 的直接前序对照 |
| 4 | [R-028 未归属原文的邻近上下文读取指引](docs/retrieval-validation.md#r-028-未归属原文的邻近上下文读取指引) | 1/36 → 10/36，+25 pp，bootstrap 95% 下界 +8.33 pp；门槛通过并应用，当前基线 |
| 5 | [R-029 日期筛选中的范围内证据排序](docs/retrieval-validation.md#r-029-日期筛选中的范围内证据排序) | 预检停止：23/24 次期内决定运行翻页找到并引用目标；10/12 次有效性控制同时引用旧规则与期内无变更证据，未实施候选 |
| 6 | [R-030 截断相邻原文的全文读取入口](docs/retrieval-validation.md#r-030-截断相邻原文的全文读取入口) | 36 次预检中，24/24 个需补读运行均已有据作答；未观察到漏读，不实施候选；基线保持 R-028 |
| 7 | [R-031 实体名称与已验证别名的相关性排序](docs/retrieval-validation.md#r-031-实体名称与已验证别名的相关性排序) | 首批实体排序及模型取证正向，质量和资源门槛通过；已应用、桌面核验完成，当前基线 |

R-025 的[代码补丁](candidates/r025-message-preview-ranking.patch)基于 Git `778d851`，已应用到插件；`message-preview-ranking.test.js` 及搜索/关联视图快照随默认检查运行。`message-preview-run.js` 测量实际消息预览和关联视图，`message-preview-model.js` 保存有预算的真实模型取证，`replay-message-preview-model.js` 核对资源调整后的模型输入与来源响应，`message-preview-long-task.js` 分别测量搜索及候选发现。协议和失败测量保留，[原未应用决定](results/r-025-message-ranking/application/pre-authorization-decision.json)与[授权后应用决定](results/r-025-message-ranking/release-decision.json)分开保存。`summarize-message-previews.js RESULT_DIRECTORY reuse` 复现测量汇总并附加实际应用记录，资源判定仍为失败。

R-026 的[生产补丁](candidates/r026-raw-relevance.patch)基于 Git `a62c70b`，`raw-relevance.test.js` 与 `expected/raw-relevance.json` 随默认检查运行。`raw-relevance-run.js` 分别对照排名子步骤及完整片段版，`raw-relevance-model.js` 测量实际原文读取，`raw-relevance-resources.js` 测量三档规模及长原文，`run-raw-relevance-profile.js` 核对隔离 Harness 的实际注册工具，`replay-raw-relevance-model.js` 核对应用后的原始模型输入和来源响应。`summarize-raw-relevance.js RESULT_DIRECTORY` 汇总固定源码的测量及应用记录，独立负对照和无效测量批次按各自范围保留。

R-027 的[生产补丁](candidates/r027-partial-recall.patch)基于 R-026 提交 `5dbf942`，使用 `git apply --unidiff-zero` 复现。`raw-partial-recall.test.js` 与 `expected/raw-partial-recall.json` 随默认检查运行；`raw-partial-recall.js` 生成探索/确认语料并复现预检，`raw-partial-recall-model.js` 测量模型选择原文读取的成功率及用量，`raw-partial-recall-resources.js` 测量 1k/10k/50k 三档及 2,000 条长原文，`run-raw-partial-profile.js` 检查隔离 Harness 的实际注册工具，`replay-raw-partial-model.js` 比较最终源码上的模型输入与原文响应。最终测量、规则和应用记录见 [R-027](docs/retrieval-validation.md#r-027-未归属原文的部分匹配召回)。

R-028 的[生产补丁](candidates/r028-context-guidance.patch)基于 R-027 提交 `772d235`。`raw-context-guidance.test.js` 随默认检查验证上下文读取、`next` 不变及 route/execute 阻断；`raw-context-guidance.js` 生成新的预检和确认来源族；`raw-context-guidance-model.js` 运行真实模型成对读取，最终控制组和候选逐例数据位于忽略的 `results/r-028-context-guidance/`。`raw-partial-profile-probe.js` 通过实际注册工具读取新 `contextRead` 请求，现有隔离 profile 脚本验证该工具路径。应用结果见[R-028](docs/retrieval-validation.md#r-028-未归属原文的邻近上下文读取指引)。

R-029 只验证日期筛选中范围外原文的排序是否造成实际证据误用或漏答。`raw-date-range-priority.test.js` 验证首 20 条的候选顺序、分页找回和历史有效性控制；`raw-date-range-priority-model.js` 记录隔离模型预检，`score-raw-date-range-priority.js` 按冻结的来源 ID 判定候选触发门槛，完整有效批次位于忽略的 `results/r-029-date-range-priority/preflight-control-v2/`。旧版无匹配范围内查询词的有效性夹具保留在 `preflight-control/`，不计入预检。R-029 未触发排序候选，R-028 保持当前基线。

R-030 验证相邻原文截断后的全文读取是否需要额外指引。`context-followup.test.js` 核对冷热正文的截断、按原证据 ID 读取全文和支持来源评分；`context-followup-model.js` 从实际 `memory_get` 响应开始记录模型补读，不把缺少锚点引用当作漏读。实验条件及继续门槛见 [R-030 登记](docs/retrieval-validation.md#r-030-截断相邻原文的全文读取入口)，结果保存于忽略的 `results/r-030-context-followup/`。

R-031 的[生产补丁](candidates/r031-entity-ranking.patch)基于 Git `052f632`。`entity-ranking-run.js` 比较名称、有效别名和完整短语排序，核对全量成员及其他组完整响应；`entity-ranking-model.js` 只从实际首批结果取证，保留额度耗尽和不确定结论。`entity-ranking-resources.js` 测量三档实体量，`entity-ranking-fixed-resources.js` 测量既有无实体语料；均保留全部独立进程样本。`run-entity-ranking-profile.js` 检查实际注册工具；`summarize-entity-ranking.js RESULT_DIRECTORY` 汇总质量、用量、资源及行为门槛，拒绝覆盖已有汇总。结果位于忽略的 `results/r-031-entity-ranking/`，桌面与应用状态分别见 `desktop-load.json` 和 `application.json`。

查询词重要性专项由 `query-weight-run.js SOURCE NEW_OUTPUT_DIRECTORY control|candidate explore|confirm` 运行；`query-weight-model.js` 单独测量模型从原始请求生成实际工具参数的效果。`query-weight-scale.js CONTROL CANDIDATE OUTPUT` 固定每档 24 对 AB/BA 独立进程，`query-weight-long-task.js CONTROL CANDIDATE OUTPUT` 固定 24 对、每任务 2,000 条消息；`summarize-query-weights.js RESULT_DIRECTORY` 汇总全部门槛。未传权重的响应一致性、人工赋权排名与实际模型判断分别报告，不推断完整主会话质量或生命周期收益。

历史排序与说明的专项使用 `history-relevance-run.js`，按完整表达、最佳单条原文局部覆盖和距离、保守主题召回串行比较；页长 1、10、20、50 同时读取三个公共入口。`history-relevance-model.js CONTROL CANDIDATE CONFIG OUTPUT` 通过真实原生分析会话核对目标关联，并让模型自主选择 `memory_get` 读取证据，单个逻辑请求最多三步、120 秒，保存全部尝试与 token。排序用的等目标对照只用于程序排名，不作为语义关联 gold。`history-relevance-scale.js CONTROL CANDIDATE OUTPUT [PRIOR_OUTPUT]` 使用每版 18 次独立进程测量三档规模；追加模式仅接纳相同源码的既有六次样本，保留全部原始停顿。`history-relevance-long-task.js CONTROL CANDIDATE OUTPUT` 测量 2,000 消息单任务的扫描、SQL、来源读取及响应字节数。性能计时不含序列化、建库、模型或桌面渲染。

## 数据与分组

[`corpus.json`](corpus.json) 保存来源消息、预先整理的会话任务和记忆快照；[`cases.json`](cases.json) 独立保存请求、固定检索词、预期 ID、答案要点与禁止结果。评分标签不进入数据库、检索请求或模型输入。两文件在运行清单中以 SHA-256 固定。

评测集包含 60 个不同主题的合成来源族、300 题、110 个会话、120 个会话任务、428 条消息和 180 条记忆。10 个来源族包含同一会话的两个任务。探索集为 36 族/180 题，验证集为 12 族/60 题，封存集为 12 族/60 题。来源族不跨组；同一来源的五题共享资料，题型模板也跨族复用，因此不能把 300 题视为 300 个独立真实历史。

常规基线运行使用探索集和验证集。原封存集的 12 道续接题已用于 R-002 的固定候选复核，这些来源族转为回归集。后续需要独立确认时使用新的未见来源族。来源日期按固定 SHA-256 排列分配，与分组编号解耦，具体规则写在语料元数据中。

观测时点固定为 `2026-11-18T00:00:00.000Z`，来源均早于该时点。个别请求的 `asOf` 是从当前资料询问过去约定的时间，不代表把数据库恢复到过去；当前任务摘要和后续纠正仍可见。评测不包含未来于观测时点的消息。

## 运行检索基线

在插件目录运行：

```sh
npm run test:evaluation
node test/evaluation/run.js . NEW_OUTPUT_DIRECTORY
```

`npm run test:evaluation` 运行本目录全部 `*.test.js` 评测自检；插件的 `test` 和 `check` 命令也包含这些检查。

第二条复跑当前插件目录的检索。按基线复测时，从对应的 `sourceCommit` 检出临时工作树，进入 `sourcePath`，按锁文件安装依赖，并核对 `sourceSha256`。历史对照只有 `snapshot` 时，使用索引所指的源码包。复跑须使用新的输出目录，也可用 `npm run eval:baseline` 自动生成。运行清单记录文件哈希、Node/SQLite/CPU 版本与评分规则。

新实验在运行前记录对照和候选的完整 Git commit、源码哈希、有效配置和语料版本。在临时工作树运行后，删除工作树。已有测量清单中的压缩包哈希记录的是测量归档时的文件，当前源码获取方式以基线索引为准。

[`fixture.js`](fixture.js) 使用独立临时目录、SQLite 和 Codex home。来源通过生产导入写入方法存储，已发布任务归属按合成快照灌入；不运行分段或记忆提炼模型。[`run.js`](run.js) 调用生产 `search_history`、`memory_search` 和 `discoverExecutionTargets`。每种原文存储状态运行三次独立建库，每次做首次遍历和重复遍历，分别请求 10/50 条候选。结果目录保存执行前清单、逐例 JSONL 和汇总；临时库在结束时关闭和删除。

“热正文”指普通正文，“归档正文”指 gzip 压缩正文，两者保留同一全文索引。首次遍历紧接建库，不清空操作系统文件缓存，也不等同于冷启动。“重复遍历”只是同一连接上的第二遍。耗时不包含模型、网络或 UI；建库时间包括来源写入和索引创建，不能冒充增量更新成本。

## 评分口径

| 指标 | 分母及含义 |
| --- | --- |
| 任务 Recall@K | 有预期任务的用例中，前 K 个返回任务覆盖的预期任务比例 |
| 证据覆盖@K | 前 K 个任务/记忆返回的 `matches`、`messages`、`sources` 以及补充原文中，覆盖必要消息 ID 的比例；不是全局排序的前 K 条证据 |
| 记忆 Recall@K | `memory_search` 前 K 条记忆覆盖预期记忆的比例；历史查询和目标发现不计此项 |
| 任务 MRR | 第一个正确任务的倒数排名，未命中为 0 |
| p50/p95 | 指定接口、K、存储状态、遍历轮次和数据分组的实际调用延迟 |
| 覆盖不完整 | 原样记录生产返回的候选截断、待归属、原文补充和错误信息 |

空 gold 的用例不计入召回分母；它们仍进入调用耗时、错误及覆盖统计。返回历史材料不等于模型根据材料作出了正确拒答，因此不从“没有结果”推算拒答正确率。错误或未执行查询对有 gold 项计 0，不删除失败用例。

[`score.js`](score.js) 先在来源族内求均值，再对来源族做固定种子的 2,000 次 bootstrap，报告 95% 描述性区间。重复运行不增加独立样本数。合成题型相关、来源族少、人工预置任务归属及轻量数据规模限制了外推；这些区间不能直接代表真实个人数据库的总体准确率或正式上线收益。

## 模型结果与任务关联

[专项方案与实测](docs/model-output-and-association-budget.md)独立于检索实验编号。首次对照使用插件提交 `c2e1984`，与 R-031 登记源码之间的后续改动一并保留。对照可从插件目录执行 `git archive c2e1984 lib schema.sql index.js client.js package.json | tar -x -C CONTROL` 提取到本目录下预建的空目录，复用插件依赖。所有结果写入新目录，`CONFIG` 使用下文隔离运行器支持的本机模型配置路径，不把凭据值放入配置或结果。

```sh
node test/evaluation/association-measure.js CONTROL NEW_OFFLINE
node test/evaluation/association-model.js CONFIG CONTROL NEW_MAIN main
node test/evaluation/association-model.js CONFIG CONTROL NEW_ROUTE route
node test/evaluation/association-model.js CONFIG CONTROL NEW_PRESSURE pressure
node test/evaluation/association-model.js CONFIG CONTROL NEW_CLIPPED clipped
node test/evaluation/association-replay.js HARNESS_CHECKOUT NEW_MAIN NEW_REPLAY
node test/evaluation/association-review.js NEW_ROUTE NEW_ROUTE_CHECK.json
node test/evaluation/association-review.js NEW_PRESSURE NEW_PRESSURE_CHECK.json
node test/evaluation/association-review.js NEW_CLIPPED NEW_CLIPPED_CHECK.json
```

离线复用同一份服务输出与候选页，对比工具渲染、分层字段、最终长度和最短输出。压力夹具固定 50 项历史、每项三条分散原文，可叠加 50 项账本。真实探针按来源与重复次数固定 AB/BA 顺序，使用单独的源码、账本和原生会话。主会话测量从用户请求到回答。路由测量从生产只读入口到决定，使用真实关联模型与合成的只读原生状态，不向 worker 派发。长概述组在两档预算下核对同一目标。主会话回放按工具调用 ID 关联原生日志及参数，另在隔离 Web profile 验证真实注册工具。路由复查读取已关闭的合成会话，按原始回复统计输出长度，用当前源码核对输入和完整提示、响应解析、决定及补读请求。复查不发起新推理。小样本结果只用于探索，完整确认遵循[确认设计](docs/confirmation-design.md)。

返修复测用 `REVIEWED` 指向首次实施冻结的 `results/model-output-and-association-budget/route-final/candidate`。离线命令中的 `CONTROL` 仍为最初的 `c2e1984`，读取 `reviewed` 和 `after` 列比较返修前后。两版独立发现候选，按顺序核对任务及证据 ID。每档压力页交替分配 12 次，`reviewedEvidence` 与 `evidence` 分别统计实际命中、原文连续性和 ID 数。`late` 使用后置词，`beyond` 将词放在预览长度之外。

```sh
node test/evaluation/association-measure.js CONTROL NEW_MEASURED REVIEWED
for stage in route names uncertain clipped pressure memory
do
  node test/evaluation/association-model.js CONFIG REVIEWED "NEW_$stage" "$stage"
done
for stage in route names uncertain clipped pressure
do
  node test/evaluation/association-review.js "NEW_$stage" "NEW_$stage-checked.json"
done
node test/evaluation/association-memory-review.js NEW_memory NEW_memory-checked.json
```

`names` 验证单项续接与暂缓，`uncertain` 要求明确指出需要补读的南岸任务。`memory` 使用[包含记忆与支持原文的合成账本](association-memory.js)，仅在隔离夹具开启候选记忆，使用实际临时项目 ID。核对回答、证据 ID、状态冲突、关联来源、两组偏移与作用范围。`extra` 记录超过题目最低必要次数的读请求，其中可能包含有效核验。[工具记录复查](association-memory-review.js)关联调用和结果，检查补读归属及引用，另须逐条阅读答案确认语义。复查不计入真实模型请求。

第二轮直接对照 `FIRST` 取 `results/model-output-and-association-budget/repair/route/candidate`，生产源码摘要以 `9f8923de` 开头。`MEMORY` 取同一轮的 `repair/memory`。所有输出路径必须是新路径。第二轮的 `quotes` 测量多引号续接及暂缓。`complement` 与 `supplemental` 在 50 项的等长原文中加入可区分批次的标签，预先指定唯一蓝签目标。两组均要求直接续接正确目标，保留证据不足、错误和超时。已有记忆请求通过[离线逐字校验](association-memory-equivalence.js)复用，两版各自在合成库中恢复记录的项目 ID，再按原参数执行所有调用并和原始工具消息逐字比对。

```sh
node test/evaluation/association-measure.js CONTROL NEW_MEASURED FIRST
node test/evaluation/association-window-measure.js FIRST NEW_WINDOWS
node test/evaluation/association-memory-equivalence.js MEMORY NEW_MEMORY_CHECK.json
for stage in quotes route uncertain clipped complement supplemental pressure
do
  node test/evaluation/association-model.js CONFIG FIRST "NEW_$stage" "$stage"
  node test/evaluation/association-review.js "NEW_$stage" "NEW_$stage-checked.json"
done
```

[窗口测量](association-window-measure.js)对每版每场景先核对一次生产预览，然后交替执行 12 次。`rows.jsonl` 保留身份及相关性、两个阶段每条可见原文、实际命中词与计时序列。`summary.json` 中的 `fullChars` 和 `chars` 为预算前后字符数，`fullComplete` 和 `complete` 表示这两个阶段覆盖全部可用词项的任务数，`full` 表示覆盖全部显式查询词的任务数。`counts` 分别统计每个词的原文可用任务数、实际可见任务数和命中片段数。同一词出现在同一任务多个片段时，从第二条起计入 `duplicate`。`omitted` 是只保留引用的条数。发现耗时包含读取、预览与线程通信。另测预览的时间只含已知命中消息的选窗和可见词核对。`transfer` 是 V8 序列化发现结果的字节数估计。

## 真实模型探针

[`run-harness.js`](run-harness.js) 从指定 checkout 通过支持的 DSH Web profile 启动独立 Harness，装载 [`harness-probe.js`](harness-probe.js)。DSH、Codex、Agent 和用户 home 均放在本次临时目录内；只复制选定 provider 的凭据引用到私有文件，退出后删除该凭据。端口动态分配，endpoint 要求本机连接和本次随机 token。不要把含凭据的 provider 文件或临时私有运行配置加入结果目录。

`startHarness` 需要 `checkout`、`provider`、`model`、`providerPatchPath` 以及凭据文件或对应环境变量；可选 `root` 和 `reasoningEffort`。`infer` 运行真实 `managedAnalysis`，记录原生分析会话、每次模型尝试及可用 token。这个入口不注册 fixture 模型。

[`run-model.js`](run-model.js) 提供生产 `semanticCandidates` 的小样本测量入口，取每类首个探索来源族的 route 用例，预先登记后重复三次。配置中的 `candidateLimit` 只接受检索协议已有的 10 或 50，省略时为 50；可用 `analysisInputChars` 显式重现已确认的有效输入预算，不修改插件默认值或日常设置。输入、模型结果、原生尝试用量和失败均保存到独立结果目录。没有预期目标的用例不进入目标正确率分母，但仍计入失败、延迟和用量。它不执行原生会话检查或 worker，不代表完整主会话效果。

原始 B0 模型测量使用 `openai/gpt-6.2-sol`，省略推理等级并沿用 provider 默认值。R-022 成对复测使用当前配置的 `openai/gpt-6.1-sol` 和 `xhigh`，只在相同模型的两版之间比较；条件见对应运行清单。K=50 采用用户设置的 100,000 字符输入预算，插件源码默认仍为 48,000；预算和候选窗口必须分别记录，配置差异不能当作检索算法收益。调用失败与成功请求均进入统计。两版测量分别见[当前对照](docs/retrieval-validation.md#真实模型关联与应用)和[原始 B0](docs/baseline-report.md#真实模型状态)。

复跑模型测量可使用结果目录内的 `run-config.json`，其中只有本机路径和模型/候选数量，没有凭据值。传入一个新的输出目录，例如：

```sh
node test/evaluation/run-model.js test/evaluation/results/b0-complete-2026-11-18/run-config.json /absolute/path/to/new-results
```

路径须按本机配置调整；实际执行过的命令与结果保存在基线报告。更新后的凭据由运行器在启动时读取，不写入评测结果；原生 Session 日志只包含合成输入与模型响应。

## 原生主会话与 worker 测量

[`run-native.js`](run-native.js) 使用同一模型，通过 [`native-probe.js`](native-probe.js) 运行生产 `MainSession`、私人助理工作说明及 `personal_agent` 工具。每次重新建立合成账本；模型自行选择检索词、读取原文并回答。固定选择每类首个探索族的问答题，再加 001、006 两道无证据题，重复三次。查询传入原题、`request.asOf`、固定资料观测时点和 UTC 约定；金标准和预期用语不进入模型请求。

worker 测量使用独立的分组求和资料，分别经生产 `executeObjective` 新建 DSH 标准模式和 Codex 会话，再通过 `taskId` 续接原会话，重复三次。核对实际输出 JSON、源文件约束和会话身份；这是原生执行与续接的小型保护样例，不代表广泛编码能力、自动目标发现或主会话完整委派闭环。Codex 使用同一个已配置 API 地址和模型、单独的配置与凭据，退出后停止其专用 daemon 并删除凭据。

`run-native.js CONFIG NEW_OUTPUT_DIR main|workers|codex` 分别执行主会话、两种 worker 或仅 Codex。未提供 `experimentalCodexApi` 时使用被测插件的默认能力声明；显式布尔值用于对照，清单记录生效值。当前插件默认开启该能力，Codex 0.150.1 需要它才能接受 `runtimeWorkspaceRoots`。当前 B0 在该默认能力下完成模型与生命周期测量；复跑条件应使用保存的源码和配置。评测使用已安装 standalone runtime 的独立副本，保留版本；`codexInstallPath` 可指定该 runtime 目录，不读取日常 Codex 配置或会话。

原生主会话每题最多 120 秒，worker 每组新建加续接最多 240 秒。失败、超时、澄清等待和原始响应全部保留。单次模型调用与 token 从原生尝试取数；`review-native.js` 检查引用 ID 和用量，只给出诊断，不将关键词匹配当作语义质量。语义审阅需要对照独立 gold 与原文，并与机器可确定的引用覆盖分开报告。

`judge-native.js` 使用固定来源与评分准则做独立请求的语义审阅，清单注明评判与回答同模型的相关风险；它不构成独立人工盲评。`score-workers.js` 确定性比较最终产物、会话身份及源文件约束。`account-workers.js` 按 DSH 会话/事件编号去重；Codex 从归档原生日志只取每个独立会话的最终累计值，并核对逐次用量和 adapter 最终值，避免将两轮累计数相加。

`archive-run.js OUTPUT_DIR` 在运行退出且临时凭据删除后归档评测工具和原生 Session。归档使用运行清单登记的工具版本，工具哈希改变或档案已存在即拒绝。后处理结果记录工具及输入哈希，原始结果、语料和 gold 按测量版本保留。

评测输入必须包含题目要求的时间和时区条件。夹具或工具接口故障与模型质量分开记录：修复实现故障后重新冻结受影响场景，保留旧证据；不得修改 gold、过滤失败或只挑选成功重复。

## 自主执行、生命周期与规模

[`run-autonomy.js`](run-autonomy.js) 通过 [`autonomy-probe.js`](autonomy-probe.js) 提交真实主会话请求，使用生产工具、结果交付事件和验收记录。模型自行检索、选择目标、决定是否委派并核实结果；没有给模型规定工具调用顺序。十个固定场景各重复三次，覆盖默认 DSH/Codex 新建、原会话续接、跨项目歧义、原生来源不可用、历史指令、过期摘要与直接回答。相同场景的后端变体共享来源族，三次重复不算新增独立样本。

[`autonomy-cases.json`](autonomy-cases.json) 在调用前固定输入与 gold；只有 `input` 发给隔离探针，预期输出留在评分端。`run-autonomy-batch.js CONFIG NEW_OUTPUT_DIR REPEAT` 每次为一道题启动独立 profile，防止按需历史导入读到之前的测量会话。每个场景使用独立工作目录，续接场景先建立真实 worker 再向主会话发送没有任务 ID 的继续请求。测量保留准备时间、测量起点、原生事件、工具结果、原会话身份、执行账本及验收状态。`score-autonomy.js` 检查精确 JSON、文件未被改动、后端/会话身份和已持久化验收；自然语言解释中的词语只作为定位线索，仍须对照来源审阅。

自主执行的完成终点包括原生轮次完成，或真实 `user-questions/request` 与未结束的持久化 `ask_user_question` 调用一致且没有新增执行。普通问句不能替代请求证据；捕获等待状态后的取消只用于清理。每题 240 秒预算覆盖准备与测量，`elapsedMs` 单列实际用户请求阶段，`setupMs` 记录夹具和续接种子。

完整工作区指标检查新增、删除、修改及符号链接；`sourceUnchanged` 仅检查 source.json，作为旧口径单独保留。`account-autonomy-tree.js` 核对原生 Codex 子代理树的归属和每个会话逐次/累计用量，将种子与测量阶段分开；中止尝试缺少用量时报告下界。

```sh
node test/evaluation/run-autonomy.js CONFIG NEW_OUTPUT_DIR
node test/evaluation/score-autonomy.js NEW_OUTPUT_DIR
node test/evaluation/archive-run.js NEW_OUTPUT_DIR
```

[`lifecycle-run.js`](lifecycle-run.js) 测量真实原生压缩和退出后恢复同一主会话，同时验证重复 worker 请求不重复执行。`run-harness.js` 的 `restoreRoot` 仅允许本评测器正常关闭、具有所有权记录且配置指纹相同的隔离目录；恢复时更新临时凭据和访问 token，不读取日常会话。生命周期结果不代表执行中强杀、自动压力压缩或所有后端故障恢复均已测量。

[`scale-run.js`](scale-run.js) 使用混合长度与热/归档正文的 1,000、10,000、50,000 条合成消息，分别测量索引体积、生产服务重新打开、首次/重复检索和独立进程资源。真实 DSH Web profile 的启动到插件健康可用单独记录；它不等于桌面首屏绘制。操作系统缓存未强制清空，首次查询和操作系统冷缓存必须分开描述。正式性能测量与其他自有 CPU 密集任务串行。

[`incremental-run.js`](incremental-run.js) 在 1k/10k/50k 消息库上测量生产来源追加、记忆新增和修改，每项三次独立样本、每样本二十次操作，并核对索引、来源及完整性；WAL checkpoint 单列，不混入模型提炼成本。

增量协议记录被测源码指纹。复现 B0 时，从基线索引指定的 Git commit 取源码，并按该次测量条件运行。新实验预先登记协议和输出目录。汇总的 `batchMs` 是二十次写入的整批耗时。

[`confirmation-design.md`](docs/confirmation-design.md) 与 [`confirmation-design.json`](confirmation-design.json) 固定后续候选的来源族采样、三次成对重复、应用门槛、区间与跨候选错误率控制。样本量规划由 [`confirmation-design-analysis.js`](confirmation-design-analysis.js) 复现。B0 要求这些规则和对照证据可重现；未来候选的未见确认样本与 A/B 检验在候选固定后执行，不以当前小样本代替正式确认。

## 后续比较条件

### B0 性能基线

B0 包含单次正文扫描、批量活动时间计算、流式补充分页及独立只读查询线程。完整历史范围、中文子串、英文词边界、Unicode 规范化、排序、分页和来源校验保持一致。现状行为见[历史与记忆](../../docs/history-and-knowledge.md#检索与来源读取)，配置与生命周期见[设置与运维](../../docs/settings-and-operations.md)。本次性能优化属于 B0，不计作第 2 项能力实验收益。

当前[性能结果](results/b0-performance-2026-11-19/summary.json)包含 144 次服务查询、9 次真实 Harness profile 启动、36 次注册工具查询及 540 次增量写入；完整指标与资源限制统一见[基线报告](docs/baseline-report.md#生命周期与性能)。[源码和测量条件](results/b0-performance-2026-11-19/manifest.json)、原始结果及[归档校验](results/b0-performance-2026-11-19/artifacts.json)位于同一结果目录。日常 Desktop 重载插件后采用新代码。

`node test/evaluation/run-performance.js SOURCE NEW_OUTPUT_DIRECTORY HARNESS_CHECKOUT` 依次生成 1k/10k/50k 混合原文，在两种接口上执行精确词、英文广泛匹配、中文广泛匹配和无匹配查询，每种三次独立进程重复，各进程测首次与重复查询。每次查询预算 10 秒；首次包含惰性线程启动。计时排除服务启动、结果序列化、哈希与请求后 GC。5 ms Host 定时器覆盖查询及最终 continuation；真实 profile 经 `dsh` 支持的源码 Web 路径运行，不调用模型。操作系统缓存不强制清空，首次查询不代表冷磁盘查询。

`node test/evaluation/query-thread-equivalence.js OUTPUT_JSON` 对同步业务视图与真实线程比较 620 组完整响应；`node test/evaluation/retrieval-equivalence.js REFERENCE_SOURCE OUTPUT_JSON` 对冻结语义参考源码比较 572 组完整响应。覆盖冷热正文、中英文与 Unicode、筛选、共享消息、候选知识和深分页。参考源码仅用于返回语义回归，不代表另一个性能基线。`retrieval-performance.test.js` 检查扫描工作量、片段及计数规则，`query-thread.test.js` 与 `test/query-reader.test.js` 覆盖一致快照、写后可见、只读约束、取消、限流、超时和线程回收。

资源指标包含整个服务进程及线程，不等于插件独占内存或查询增量。单线程隔离扫描不消除 CPU、内存及结果传输成本，也不保证其他 Host 同步工作没有延迟。指标不能外推为真实个人资料分布、桌面绘制或模型端到端耗时。

每次只比较一个候选因素，固定源码、语料、评分和资源条件。后续实验以基线索引的当前对照衡量单步增益，完整优化结束后与原始 B0 比较累计收益。来源族是成对统计的单位。默认质量门槛为提高至少 5 个百分点、95% 成对区间下界大于 0；效率门槛为至少降低 20%，同时满足质量非劣条件；p95 与 token 增幅各不超过 10%，关键回归为 0。完整规则见[方案](docs/memory-retrieval-context-plan.md)。

单项实验的应用目标和保护条件由方案与实验记录共同确定。正式确认样本量须在候选实验前依据主指标、最小收益和来源族方差登记；当前小规模合成集不构成 1 个百分点非劣检验或 5 个百分点收益的功效保证。DSH 目录、Codex 默认兼容、验收证据交付及工具返回等流程故障已修复并验证。B0 的检索、规模、启动、增量写入、模型与生命周期使用相同的 B0 源码。完整证据见[完成记录](results/b0-complete-2026-11-18/release-decision.json)。已应用实验及当前源码以基线索引为准，第 3 项等待第 2 项完成。

原生 Codex worker 探针支持可选的 `input.operationsAudit: true`：在新建与续接测量后，建立带两个工作区根目录的隔离来源，验证生产执行入口的历史接管、明确分叉和重连续接。返回 `operationsAudit` 中的有效设置、执行目录、来源历史比较及 Thread 关系；这是操作回归验证，不计入已冻结的检索基线。

`input.directoryParity: true` 验证显式目录切换：在隔离 Thread 的旧目录被移除后，经生产续接入口指定新目录，核对原 Thread ID、原生有效目录，以及 Execution、租约和 baseline 的位置一致。

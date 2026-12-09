# 外部数据存储与查询：3.2 实现设计

本文件细化[主动性方案第 3.2 项](proactivity-plan.md#32-方案结论元数据驱动的外部存储与查询)已确认的原则，确定表、物理字段、元数据映射、查询参数、索引及查询路径。设计日期：2026-12-04。配套 [SQL 定义](proactivity-external-schema.sql)仅为设计产物，尚未接入插件。3.3 已确认通过现有 `personal_agent` 的三个只读 action 查询；3.5 已确认导入 Skill、通用写入入口与 DSH 原生定时任务的接入方式，具体来源获取流程由用户与普通会话 Agent 定制。

## 存储布局和职责

所有外部来源共用一个 `external-data.sqlite`，默认位于插件 `dataDir`，路径由新增配置 `externalDatabasePath` 指定。采用独立库是因为[现有数据库管理](../../lib/database.js)的记忆初始化及部分重建操作枚举全库表；外部表放入其中会改变这些操作的管理范围。独立库只增加外部数据的连接与初始化，不修改内部查询、现有记忆索引和 Task 数据。外部查询复用只读 Worker 的管理方法，使用独立连接和队列；并发资源策略在第 6 项讨论。

四张业务表保存事实，一张派生字段索引表和一张 FTS 虚拟表负责查询。`source_changes` 与 `source_change_state` 保存来源写入变化和变化流身份，支持第 2、6 项的增量发现。数据源之间不分库、不各建消息表，也不为每个来源创建不同的 SQL 列或索引。初始化执行 SQL 定义；不从现有内部记录搬运数据。连接复用现有的外键、WAL、事务和只读查询设置。

外部库与账本复用现有备份设置，按完整备份组管理；现有“初始化记忆”保留正在使用的外部库，但会删除托管备份组中的外部副本。来源删除、全库清空、索引重建及空间清理各自的范围，以及恢复后的跨库引用核对，见[第 9.4 项](proactivity-plan.md#94-已确认双库备份恢复与清理范围)。

数据展示和维护归属与记忆系统并列的独立“外部数据”页面，具体布局与职责见[第 9.2 项](proactivity-plan.md#独立外部数据页面)。来源列表和详情展示元数据，记录列表、检索、原文及附件读取复用本文服务；删除来源数据位于来源详情，清空全库、重建外部索引和空间清理位于页面级维护区域。维护走 Host 管理服务，不扩充三个只读查询 action；备份设置仍使用现有设置页，来源登记与定制导入通过普通会话完成，周期执行由 DSH 原生定时任务管理。

| 表 | 主键与主要关系 | 内容 |
| --- | --- | --- |
| `external_sources` | `source_id TEXT` | 来源描述、字段定义及默认返回字段 |
| `external_records` | 自增 `record_id INTEGER`；引用来源和可选原始载荷 | 固定技术字段与 32 个有类型的扩展槽位 |
| `external_attachment_refs` | 自增 `attachment_id INTEGER`；引用所属记录及可用 blob | 附件名称、属性、定位及内容可用性 |
| `external_blobs` | 原始字节 SHA-256 `content_hash TEXT` | 原始载荷、附件原文件或附件提取文本 |
| `external_field_index` | 本地 `index_id INTEGER`；引用记录和可选附件 | 非空、可查询字段的派生值及规范化文本 |
| `external_field_fts` | `rowid=index_id`，通过仅保留可搜索文本的视图读取字段索引 | trigram 全文索引，不再复制规范化文本 |
| `source_changes` | 自增 `change_seq INTEGER`，保留本地来源与记录定位 | 新增、修改、删除及内容可用性变化，不复制原文 |
| `source_change_state` | `singleton=1` | 本库变化流身份及已清理前缀；不表示业务记录版本 |

本地自增 ID 只表示保存位置，不是外部业务主键；对外以十进制字符串传递，避免 JavaScript 大整数精度损失。记录不设置内容、外部消息 ID 或来源消息键的唯一约束，业务去重由导入端处理。内容相同的独立记录允许共存；blob 哈希只去重相同字节。

## 表字段与约束

SQL 是完整列、约束和索引的定义。以下说明字段用途及需要由写入层验证的规则。所有普通表使用 `STRICT`；数据库外键限定来源、记录、附件和 blob 的引用，字段类型与业务映射由元数据校验补足。

### 来源元数据

| 字段 | 类型与空值 | 说明 |
| --- | --- | --- |
| `source_id` | `TEXT`，必填、主键 | 本地配置的稳定来源标识，不要求外部系统提供同名 ID |
| `source_system` | `TEXT`，必填 | 来源系统类别，例如 `wecom`；不是每条数据的结构定义 |
| `name` | `TEXT`，必填 | 显示名称，允许不同来源同名 |
| `description` | `TEXT`，必填，默认空串 | 内容范围与来源说明 |
| `fields_json` | JSON 数组文本，必填 | 下面定义的字段描述列表 |
| `default_select_json` | JSON 字符串数组文本，默认 `[]` | 未指定 `select` 时返回的记录字段；空数组仅返回技术引用和命中说明 |
| `created_at_ms / updated_at_ms` | `INTEGER`，必填 | 本地元数据维护时间，UTC Unix 毫秒 |

同一来源的字段 `key` 必须唯一；同一个记录槽位或附件属性只映射为一个业务字段。字段含义不同但物理槽位相同的两个来源仍然合法。Agent 查看名称、说明、类型和查询能力，物理映射由服务端解析，不作为 Agent 必须填写的参数。

字段定义使用以下 JSON，对象字段固定，未知键和非法类型在保存元数据时拒绝。

```json
{
  "key": "message_text",
  "label": "消息正文",
  "description": "导入端取得的消息原始文本",
  "type": "text",
  "storage": { "kind": "record", "column": "text_03" },
  "nullable": true,
  "searchable": true,
  "filter_ops": [],
  "sortable": false
}
```

`key` 使用小写字母、数字和下划线，以字母开头，在来源内作为业务字段标识。`type` 为 `text / integer / number / datetime / boolean`。`storage.kind` 为 `record / attachment`，`column` 只能从本设计的槽位或附件读取属性白名单中选择。`nullable` 约束写入时是否允许缺值，`searchable` 只对文本类型开放，`filter_ops` 是合法操作的子集，`sortable` 只对记录的单值字段开放。附件字段始终允许没有值或附件，不能将其设为必填。

已使用的 `key / type / storage` 不允许直接改变含义。新增字段使用未占用槽位；修改说明或查询能力时，受影响字段索引与元数据在同一事务更新，避免查询声明与索引不一致。容量不足时明确拒绝新增字段，不静默将其放入不可查询的扩展 JSON。

### 记录与扩展槽位

| 字段组 | SQL 定义 | 说明 |
| --- | --- | --- |
| 技术引用 | `record_id`、`source_id`、`ingested_at_ms`，必填 | 本地定位与接收时间；入库时间不替代业务时间 |
| 原始载荷 | `raw_content_hash`、`raw_mime_type`，均可空且同时存在 | 导入端确实提供原始载荷时保存；没有则由已保存字段提供内容读取 |
| 来源定位 | `source_locator_json TEXT NOT NULL DEFAULT '{}'` | 导入端提供的链接、文件位置或其他定位信息 |
| 文本槽位 | `text_01` 至 `text_16`，`TEXT NULL` | 正文、标题、名称、ID、枚举等；各来源通过元数据解释 |
| 整数槽位 | `integer_01` 至 `integer_04`，`INTEGER NULL` | 写入接口接收 JSON 安全整数；超出范围的标识应声明为文本 |
| 数值槽位 | `number_01` 至 `number_04`，`REAL NULL` | 有限浮点数；要求精确十进制的值使用带单位说明的缩放整数或文本 |
| 时间槽位 | `time_01` 至 `time_04`，`INTEGER NULL` | UTC Unix 毫秒；输入时间必须能明确时区 |
| 布尔槽位 | `boolean_01` 至 `boolean_04`，`INTEGER NULL`，值为 0 或 1 | 对外使用 JSON 布尔值 |
| 非查询扩展 | `extra_json TEXT NOT NULL DEFAULT '{}'` | 保存未声明为查询字段的附加信息，可随详情读取，不能在查询中任意指定 JSON 路径 |

32 个槽位是首版存储结构的容量，不表示每个来源都要填满。全部业务槽位均可在 SQL 中为空，来源的必填规则由写入接口校验。`NULL` 表示缺值，空字符串是实际文本值，二者不混用。SQL 类型可以验证基础存储类型；安全整数、有限数值、必填条件及字段与槽位类型对应由输入校验完成。

企微实验映射：`group_name → text_01`、`sender_name → text_02`、`message_text → text_03`、`group_id → text_04`、`sender_id → text_05`、可选 `source_message_id → text_06`、可选 `reply_to → text_07`、可选 `message_time → time_01`。这些字段的实际可用性由导入样本决定，来源消息 ID 不设唯一约束。另一个文档来源可以使用 `title → text_01`、`category → text_02`、`content → text_03`、`city → text_04`。

### 附件与原始内容

附件表保存 `record_id`、可空的 `source_attachment_key / file_name / mime_type / byte_size`、定位 JSON，以及两组内容字段。`content_state=reference_only / available / unavailable` 描述原文件是否取得，只有 `available` 才有 `content_hash`；`text_state=not_extracted / available / unavailable` 描述文本是否取得，只有 `available` 才有 `text_content_hash`。两组状态只描述内容可用性，不表示业务记录状态。

元数据允许附件读取属性 `file_name`、`mime_type`、`byte_size` 和 `text`。前三项读取附件表，`text` 读取已取得的 UTF-8 文本 blob。业务字段可以分别命名为 `attachment_name`、`attachment_type`、`attachment_size`、`attachment_text`。附件字段为多值字段；本版不提供附件字段排序。附件来源键保留原值但不要求唯一。

`external_blobs` 保存 `content_hash`、原始字节数、`content / compressed` 两者之一及创建时间。压缩使用 gzip，哈希始终基于未压缩字节；读取复用现有大小限制、解压和哈希检查。MIME 位于引用方，因为相同字节可以有不同来源声明。附件提取文本由导入端或已有提取能力提供，本设计不另建 OCR 或文件解析流程。

### 写入变化与发现读取

普通会话参考导入 Skill，经插件通用写入入口登记来源和提交数据；职责、定时运行与进度规则见[第 3.5 项](proactivity-plan.md#35-已确认导入-skill通用写入入口与原生定时任务)。数据获取、业务去重和上游进度由来源定制流程负责，所有入库统一经过下述写入器，不由定时任务各自维护 SQL、索引或变化记录。三个外部查询 action 及后台发现 Agent 保持只读。

写入器在保存外部记录、实际修改、删除或附件可用性变化时，同事务维护数据、字段索引及 `source_changes`。附件正文晚于记录入库时，文本、索引和对应可用性变化一起提交；发现接入层据此重新检查新增材料，不因原记录已经处理而跳过。重复导入没有产生数据变化时，不登记新的内容变化。

批次提交还需在外部库同事务保存持久回执，用于提交响应未知时的结果核对和同请求重试。批次身份不代表外部消息主键，也不改变内容相同的独立记录可共存的规则。回执随外部库备份、恢复和清理管理；当前配套 SQL 覆盖数据、查询及变化读取，通用写入入口的参数和回执物理定义须在实现时补齐，不将当前草案视为完整导入协议。

变化记录的字段、删除定位、前后范围判断及 `capturePosition / readChanges / readReferencedData` 定义见[变化读取设计](proactivity-discovery.md#来源变化记录)。公共层不推断两条消息是否属于同一个外部实体，不改变现有外部查询参数或分页语义。正文仍按记录、字段或附件引用读取当前内容，发现处理进度独立保存在账本库。变化流位置与外部记录 ID 各有用途，二者不能互相替代。

## 字段索引及维护

元数据中启用关键词、精确条件或排序的非空字段产生一条索引行；记录字段按 `(record_id, field_key)` 唯一，附件字段按 `(attachment_id, field_key)` 唯一。索引同时保存 `source_id / record_id / attachment_id / field_key / value_type`。SQL 复合外键确保附件属于该记录、记录属于该来源。

| 值类型或能力 | 派生索引列 |
| --- | --- |
| 文本支持精确条件或排序 | `text_value`，保留原值，SQLite `BINARY` 比较 |
| 文本支持关键词 | `normalized_text`，使用现有 NFKC 和大小写规范化方法 |
| 整数、时间、布尔 | `integer_value`，具体含义仍由 `value_type` 和元数据限定 |
| 浮点数 | `number_value` |

仅全文检索的长正文不再复制到 `text_value`；原始片段从记录槽位或附件文本读取。索引不能将不同字段或不同附件的文本拼成一个值。缺值不建索引行，空文本仍可有精确索引行。`exists / missing` 的字段必须声明这些操作，即使不参与全文检索也需要索引其非空值。

FTS 的外部内容使用 `external_search_content` 视图，仅读取 `normalized_text IS NOT NULL` 的字段索引行；这样非文本及未启用关键词的字段不会成为缺少对应 FTS 文档的内容行，完整性核验与重建均使用同一集合。视图不保存额外数据。FTS5 采用 `trigram case_sensitive 1`，输入已经规范化。三 Unicode 字符及以上的连续文本可用其缩小候选；一至二字符关键词以及弱匹配片段使用按来源、字段和精确条件限定后的规范化文本扫描。FTS 只生成候选，最终词法核验使用共享方法；无法保证候选完整时走同语义扫描，不丢弃短词。FTS 排名不作为最终分数。

写入器在一个事务内保存原始数据、附件、字段索引和 FTS。FTS 使用外部内容表，插入时显式写入 `rowid=index_id`；改变或删除派生文本时，先用旧 `rowid / normalized_text` 向 FTS 发送删除命令，再更新字段行并加入新文本。禁止依赖未维护 FTS 的级联删除；元数据验证与多表一致性由外部写入入口统一负责。完整重建从记录和附件生成字段索引，再重建 FTS，不调用内部记忆提炼入口。

## 查询参数

以下是服务能力定义。按照[3.3 已确认结论](proactivity-plan.md#33-已确认结论外部查询-action)，来源列表和描述映射为 `external_sources`，记录查询映射为 `external_query`，详情和原文读取映射为 `external_read`；调用统一使用 `personal_agent`，服务参数放在 `external` 对象中。来源和读取 action 另用 `external.operation` 区分操作，不改变本节参数的业务含义。一次查询限定一个来源，避免同名字段跨来源具有不同含义；需要多个来源时分别查询并由 Agent 使用结果。

### 元数据与记录检索

| 操作 | 参数与返回 |
| --- | --- |
| 列出来源 | `source_system?` 精确筛选；`offset=0 / limit` 分页；按来源 ID 升序，返回 ID、系统、名称、描述及分页信息 |
| 读取来源元数据 | `source` 必填；返回全部字段标识、名称、说明、类型、可空性、查询能力、单值或多值属性及默认返回字段 |
| 查询记录 | 下表中的参数；返回记录、字段命中、分页和覆盖说明 |
| 读取记录详情 | `source / record_id` 必填；`select?`、`attachments=false`；返回字段原值、来源定位、原始载荷引用及可选附件列表 |
| 读取原文 | `source / record_id` 必填；`kind=raw / field`，默认 `raw`；`attachment_id?`、`field?`、`offset=0 / limit`。`raw` 读取记录载荷或指定附件原文件；`field` 要求一个文本业务字段，附件字段还必须指定附件 ID。文本按 UTF-16 代码单元位置读取并返回下一位置及截断标记；二进制原文件返回内容引用和 MIME |

记录详情中 `select` 缺省时使用元数据的默认字段，显式 `[]` 只读取技术引用。附件多值字段不放入 `select`，通过命中项或 `attachments=true` 返回，避免大附件正文随列表展开。记录详情的长文本按 `externalReadDefaultChars` 截断并列出 `truncated_fields`，完整字段通过原文分页读取。原文引用始终能定位本地记录、字段或附件；原始载荷未取得时返回明确的可用性信息。

| 查询参数 | 类型、默认值和语义 |
| --- | --- |
| `source` | 必填来源 ID；不存在则报错 |
| `keywords` | 默认 `[]`；每项为 `{term, fields, weight?}`；`term` 非空字符串，`fields` 为非空且不重复的业务字段列表，`weight` 为 1–5 的有限数值，默认 1 |
| `match` | `all / any`，默认 `all`；组合不同关键词条件；无关键词时不限制记录 |
| `recall` | `strict / partial`，默认 `strict`；弱召回必须显式选择，不自动补充到严格查询结果中 |
| `filters` | 默认 `[]`；每项为 `{field, op, value?}`，全部 AND；只允许元数据声明的操作 |
| `sort` | 缺省时，有关键词使用 `{by:"relevance"}`，无关键词使用 `{by:"record_id",direction:"desc"}`；另支持 `{by:"field",field,direction:"asc"或"desc"}` |
| `select` | 可选、不重复的记录字段列表，省略时使用来源默认字段；不影响关键词的搜索范围 |
| `offset` | 非负整数，默认 0；按每次请求的当前查询结果分页 |
| `limit` | 正整数，默认 20、配置上限 100；超限报错，不静默截成另一个请求 |

查询对象及条件对象的未知属性报错。字段名必须存在于该来源，关键词字段必须为可搜索文本，排序字段必须为可排序单值字段。显式字段排序省略方向时默认升序，记录 ID 排序省略方向时默认降序。相同规范化词和相同字段集合的重复条件报错；相同词但不同字段集合可以形成两个明确条件，分别计分。字段列表内任一字段命中即满足该条件；不支持隐式全部字段搜索。显式相关性排序要求至少一个关键词。

精确操作按字段类型限定：文本和布尔支持 `eq / in`；整数、浮点和时间另支持 `gt / gte / lt / lte / between`；记录字段还支持无 `value` 的 `exists / missing`。`between` 的值为下界不大于上界的两元素数组，包含两端；`in` 为非空同类型数组。时间值为明确时区的 ISO 8601 字符串，在解析时转为 UTC 毫秒；整数拒绝非安全整数，浮点拒绝非有限数，文本精确比较不做大小写或 NFKC 变换。除 `missing` 外，空值不满足比较；`eq:null` 无效，应用 `missing` 表达缺值。

所有附件精确条件必须由同一附件同时满足，记录因此需要至少一个符合条件的附件；附件字段不开放 `exists / missing`，避免将“没有附件”和“附件属性缺失”混为一谈。关键词若搜索附件字段，只读取通过这些附件条件的附件；未提供附件条件时读取该记录全部可用附件字段。不同关键词可以在同一记录的不同合格附件中命中，但单个词、短语和词距计算不得跨附件。

### 关键词和评分

`term` 表示一个完整词或连续短语。严格匹配复用现有规范化、中文连续子串、英文词边界和短语空白处理；多词 `term` 必须在同一字段值中形成连续短语。需要不连续地匹配多个词时提交多个关键词条件。对于字段列表中的每个值分别核验，不把字段拼接。

`recall=partial` 在严格核验之外允许中文弱召回：仅对至少三字的纯中文词启用，复用现有不同双字片段生成、`topicMatchThreshold` 和片段权重方法；满足阈值的片段必须来自同一字段值。含数字、下划线、其他标识符成分或多词短语不启用片段召回。一个条件取所有允许字段值中最强的一次命中；完整命中优先于弱命中，弱质量为该字段中不同片段的命中比例。返回结果明确区分完整、弱匹配和未命中条件。

相关性按以下固定顺序比较：完整命中条件数降序；完整命中条件权重之和降序；弱命中条件的权重乘质量之和降序；单个字段值内完整命中不同条件的最多数量降序；覆盖该数量的最短文本区间升序；本地记录 ID 降序。没有弱召回时弱分数为零；没有至少两个局部条件命中时区间项不参与比较。每个条件只计一次，不因出现在多个字段或附件而累加。字段内局部覆盖采用最佳单个值，不合并不同值的距离。

`match=all` 要求每个条件达到所选召回模式的要求，`any` 要求至少一个条件达到；权重不改变条件是否满足。指定字段排序或记录 ID 排序时仍执行这些准入条件，但不使用相关性排序。字段排序将缺值放在末尾，再以记录 ID 降序打破并列；时间排序只使用明确指定的时间字段。来源、标题、正文及附件字段名都不参与加权。

### 返回信息和限制

查询成功返回 `source`、已解析默认值的 `query`、`items`、`page` 和 `coverage`。每项包含 `record_id`、`selected_fields`、`truncated_fields`、`source_locator`、`raw_ref`、`matches`、`missing_keyword_indexes` 和 `rank`。列表中选取的长文本按 `externalQueryPreviewChars` 截断并保留字段读取引用，不随列表展开全部正文。`matches` 按关键词下标组织，包含词、匹配等级、计入的权重或弱分数、实际命中字段、可选附件 ID、原文片段及片段截断标记。`rank` 为 `{full_count, full_weight, weak_weight, local_coverage, local_span}`，无可比较局部区间时 `local_span=null`；字段或 ID 排序仍可返回这些解释值，但明确标记 `ranking_applied=false`。命中项使用 `keyword_index / term / grade / weight_contribution / fields`，其中 `fields` 的每项包含 `field / attachment_id? / snippet / truncated`。命中说明有长度上限，截断说明不改变记录评分或总数。

`page` 返回 `offset / limit / returned / total / has_more / next_offset / window_exhausted`；`total` 是当次请求完成筛选及匹配后的准确记录数，多个字段或附件不会重复计数。达到配置的查询窗口上限时，`window_exhausted=true`、`next_offset=null`，`has_more` 仍如实说明是否有更多匹配，调用方可缩小范围。多页请求不固定旧视图，新增数据可能改变页内容；需要重新判断时重新查询即可。相关性查询评估整个合法候选范围，再保留 `offset + limit` 个最佳记录，不先截最近一页充当全范围排名。

`coverage` 返回 `scope:"local"`、`upstream_completeness:"unknown"`、`query_complete:true`；请求了附件正文时另返回精确筛选后记录的合格附件中正文不可用的数量。分页完毕不代表外部来源已全部导入，缺少附件正文也不能解释成正文无命中。超时、取消、读取失败或索引不可用返回结构化错误，不返回伪装为完整结果的空数组或排名。

字段、类型、操作与预算错误分别使用 `UNKNOWN_SOURCE / UNKNOWN_FIELD / UNSUPPORTED_FIELD_OPERATION / INVALID_QUERY / QUERY_LIMIT_EXCEEDED`，并提供可修正的参数说明。详情或原文读取另使用 `RECORD_NOT_FOUND / ATTACHMENT_NOT_FOUND / CONTENT_UNAVAILABLE` 区分记录、附件不存在及内容未取得。只读执行沿用现有超时、取消和繁忙错误语义；不因错误自动放宽字段范围或精确条件。

实现时将以下默认预算作为可验证、可配置的插件 Config 字段；它们不是写死在查询循环中的常量。取值关系在加载时验证，实际请求在解析阶段形成完整执行参数。

| 配置 | 默认值 | 用途 |
| --- | --- | --- |
| `externalQueryDefaultLimit / externalQueryMaxLimit` | 20 / 100 | 默认页长及请求页长上限 |
| `externalQueryMaxWindow` | 5000 | `offset + limit` 上限，约束有界结果保留内存 |
| `externalQueryMaxKeywords / externalQueryMaxTermChars` | 32 / 200 | 关键词数与单词或短语的 Unicode 字符数上限 |
| `externalQueryPreviewChars / externalQueryMaxMatchDetails` | 240 / 20 | 单片段字符上限与每条记录的字段命中详情上限 |
| `externalReadDefaultChars / externalReadMaxChars` | 8000 / 32000 | 原文分页默认及最大 UTF-16 单位数 |
| `externalMaxTextBytes` | 2097152 | 单个记录文本字段或已提取附件文本的 UTF-8 字节上限及受限解压读取依据 |
| 现有 `readQueryTimeoutMs / readQueryQueueLimit` | 沿用现有配置 | 外部只读请求等待与执行总时限、独立队列长度 |

超过文本上限明确拒绝相应可检索文本写入，不静默截断后称为完整正文；原始二进制内容引用与文本索引可用性分别表达。精确附件条件、多字段文本核验及结果计数也计入同一个查询时限。预算不构成性能验收结果。

## 索引与查询路径

| 查询 | 索引与执行路径 |
| --- | --- |
| 来源或记录 ID 定位 | `external_sources` 主键；记录主键及 `(source_id, record_id)` 唯一索引 |
| 某来源按本地 ID 浏览 | `(source_id, record_id)`，支持正反向扫描；不解释为业务时间 |
| 文本等值、集合与排序 | `external_field_text(source_id, field_key, text_value, record_id, attachment_id)`，仅索引非空 `text_value` |
| 整数、时间或布尔比较、范围与排序 | `external_field_integer`，同样以前置来源和字段限定，值列为 `integer_value` |
| 浮点比较、范围与排序 | `external_field_number`，值列为 `number_value` |
| 缺值查询或字段可用性 | 记录与字段索引的 `EXISTS / NOT EXISTS`；字段存在由已声明索引能力保证 |
| 指定字段内的短词扫描或批量文本读取 | `external_field_scope(source_id, field_key, record_id, attachment_id)`，结合已筛选记录或附件集合 |
| 三字符以上的文本候选 | `external_field_fts MATCH` 返回索引 ID，再按来源、字段列表和精确条件核验；FTS 表不承担最终排名 |
| 附件列表及回查 | 附件的 `(record_id, attachment_id)` 唯一索引；字段索引按记录与附件的唯一索引定位 |
| 原始载荷和附件文本 | blob 主键；按返回命中按需批量读取，不在候选筛选阶段解压所有原文 |

请求先解析元数据，选择精确条件索引并确定候选记录及合格附件；关键词可按选择性从 FTS 或受限字段扫描获取候选，但任何路径都必须满足来源、字段和精确条件。`match=all` 可以对每个关键词的记录集合取交集，`any` 取并集；弱或短词路径不得被不完整的 FTS 集合排除。最终统一按记录核验和评分。

每个 `(record_id, field_key, attachment_id)` 的规范化文本在一次请求内尽量只读取和扫描一次，为适用的全部关键词复用匹配结果；仅为返回记录生成原文片段。SQL 按批处理和流式读取候选，复用已有有界堆的思路并适配新比较器。多条件过滤的连接顺序以实际执行计划选择，不能承诺 SQLite 同时使用每个条件的索引。查询计划和短中文词成本需在规模验证中观察。

## 写入和查询验证

需要验证：元数据类型和槽位不匹配被拒绝；同名字段跨来源隔离；无业务时间或外部 ID 的记录可读取；正文相同的两条记录保留；外键拒绝跨记录附件归属；重复派生字段被拒绝；正文与 FTS 同事务可回滚；附件仅有名称时能命中名称而不冒充已读取正文。

查询样本覆盖字段列表 OR、条件之间 ALL/ANY、同词多字段只计一次、词组不跨字段或附件拼接、跨字段独立词命中、标题与正文交换内容后评分不变、相似编号、精确条件、弱召回显式启用、缺值、时间和数字范围、当前数据分页及空结果覆盖说明。1k、10k、50k 数据规模分别观察 p95、峰值内存、索引大小、写入成本及返回体积，并回归现有主会话和 Task 查询。模型取证效果与本地 SQL 性能分别记录。

页面验证覆盖不同来源的元数据展示与条件切换、列表和工具查询结果一致、证据引用直接定位、长文本分页及附件可用性、四类维护操作的作用范围和真实执行结果。关闭关注策略总开关不影响页面查询与维护，外部维护不扩大内部记忆页面的操作范围。

导入验证覆盖普通会话加载 Skill、来源登记与复用、DSH 原生定时任务投递、批次写入及回执同事务、重复投递与响应丢失后的核对、失败不推进上游进度、备份与清理协调，以及关闭关注策略后仍可入库。定时投递、实际入库和发现处理分别记录，不能以任何一项的成功替代其他阶段。

2026-12-04 使用 Node v26.5.0 内置 SQLite 3.53.3 在内存数据库执行配套 SQL，43 项样本断言和完整性检查通过。覆盖 SQL 类型与外键、同文不同记录、字段索引唯一性、事务及 FTS 回滚、附件归属和名称/正文可用性、文本/整数/浮点查询，以及借助现有匹配函数组合的字段列表 OR、条件 ALL/ANY、跨字段词组拒绝和权重只计一次。全文索引外部内容一致性检查通过；精确文本、整数范围、数值范围、字段扫描及 FTS 的样本执行计划分别使用了对应索引。

这次检查验证 SQL 和样本处理方法，不等于完整服务已通过测试。元数据输入校验、完整查询参数解析、新排序比较器、弱召回汇总、Worker 接入、模型工具、真实导入和规模性能仍需在实现时验证；没有对运行中的数据库执行建表。

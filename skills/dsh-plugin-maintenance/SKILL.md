---
name: dsh-plugin-maintenance
description: 开发、维护、评审或排查 DeepSeek Harness（DSH）的 Cordis 插件、bundle、preset、工具和插件 UI 时使用；定位当前环境的上游插件 skill，并完成扩展点选择、生命周期、配置与验证。不用于无关项目的一般业务开发。
---

# DeepSeek Harness 插件开发维护

为 Harness 插件选择正确的扩展方式，参考当前版本的官方 skill，再完成与请求范围相符的设计、修改和运行验证。本 skill 是本机的参考入口与经验补充；上游 API、规范和模板从其原始文件读取，不复制成另一套版本。

## 确定环境与范围

- 区分仓库内插件开发、仓库外本地 bundle、已安装插件维护，以及仅设计/评审；设计或评审请求不自动变为安装任务。
- 使用任务实际对应的 Harness checkout；没有指定时，本机默认源码位置为 `/Users/chelaile/IdeaProjects/deepseek-harness`。插件源码可以在其他工作区，不能据此把插件目录当作 Harness 根目录。
- 读取适用的 `AGENTS.md`；改 Harness `packages/` 前读取 `docs/architecture.md` 和相关 `docs/defensive-patterns/`。记录实际运行版本、profile、插件入口、解析到的包目录，以及源代码与运行产物的关系。
- 当前源码和已安装版本可能不同。存在 Harness inspection 工具时先查实际 Service、Event、Config、Slot；Codex 没有这些工具时，查对应版本的包 README、类型和实现，不虚构工具调用或猜 API。
- 保持已授权任务范围。安装、重启、数据清理和发布依照用户请求执行，不从“写了代码”推导出额外授权；不覆盖无关改动或已有备份。

### 本机私人助理插件

- 私人助理插件 `@local/personal-agent-core` 的源码位于 `/Users/chelaile/IdeaProjects/skill-warehouse/skills/personal-agent-core`。Git 根目录是 `/Users/chelaile/IdeaProjects/skill-warehouse`，`origin` 为 `git@github.com:zhang-pingan/skill-warehouse.git`。直接在这份源码上迭代，在该仓库查看差异和提交。
- 从 `/Users/chelaile/IdeaProjects/deepseek-harness` 启动 Codex 可沿用 Harness 项目说明、技能和文档。桌面 profile 的 `~/.dsh/profiles/desktop/node_modules/@local/personal-agent-core` 通过 `/Users/chelaile/Documents/deepseek-harness/default-workspace/personal-agent-core` 的符号链接解析到 Git 管理的插件目录。
- 在插件目录运行 `npm run check` 可执行本地检查。核对桌面加载时，解析 profile 的插件链接，重启桌面 App 后打开私人助理的「后台状态」和「记忆系统」，确认两处能读取数据。插件依赖和本地评测结果按仓库的 Git 忽略规则管理。

## 先读哪些上游 skill

首次使用先看 [上游资料入口](references/upstream-skills.md)，再按修改面读取，避免一次加载所有规范：

| 修改面 | 主要 skill |
| --- | --- |
| 新插件、本地 bundle、安装与运行故障 | `cordis-plugin-development`，以及其中相关 Host/UI/实践参考 |
| Loader YAML、patch、依赖、`isolate` | `cordis-composition-reference` |
| 增改模式或决定 Host/preset 放置位置 | `editing-cordis-compositions` |
| 工具定义、system prompt、上下文加载 | `agent-experience` |
| 错误、异步工作与卸载 | `dsh-error-handling`；生命周期改动或专项审查时读 `cordis-styling-nitpicking` |
| Session 恢复状态、插件页面、定时器测试等专项 | 按资料入口选择 projection、UI、测试等对应仓库 skill |

前四项来自 Harness 创造模式（`cordis`）携带的 skill，优先读取与目标版本相符的原件。只有用户要求调整模式时才修改 preset；普通插件维护不需要重写 `standard`。

## 设计与修改

1. 确认当前功能的实际调用链：Loader row → 插件入口 → 服务/事件/工具或 Client slot → 存储与外部资源。先定位故障和所有者，再决定改动位置。
2. 选择现有扩展点，复用框架的注册、Session projection、Conversation、settings 和配置编辑机制。业务行为留在所属插件，不向 agent loop、通用 carrier 或其他插件添加专用分支。
3. 区分 Host 共享服务、preset 的作用域贡献和 Client 渲染。修改已有 preset 前核实影响范围；需要实例隔离时把 provider 与其 consumers 放在同一 realm。
4. 将配置默认值、范围与解析放在 owning Config 中；对外配置不可仅靠 `DEFAULT_*` 常量。按当前配置编辑 API 保存修改，不由插件重写用户的 profile 文件；秘密交给 credentials 服务。
5. 每项注册、定时器、订阅、连接、进程与在途操作均有作用域所有者。卸载先停止接收新工作，等待已接收工作及其必要写入完成，再释放依赖；不能只发出 abort/kill 就宣称清理完成。
6. 模型可见内容通过支持的 Session 记录路径进入，使请求可重建。Session 派生状态优先使用 owning projection，独立的跨会话业务记录使用对应存储服务。新增 Session 事件必须遵守适用的事件注册与格式规则，不能随意追加未知类型或依赖全日志反复扫描。
7. UI 操作和 agent tool 共享 Host 业务方法；审批、授予权限等用户专属动作不因增加工具而开放。插件界面使用适用版本支持的 Client 接口、主题和 locale，选择现有 slot 与布局。

遇到启动、历史扫描、重复任务、HMR、配置保存或外部执行问题，读 [开发维护经验](references/maintenance-practices.md) 中对应条目。这里的经验是按触发条件使用的检查点，不要求每个小改动重构整套插件。

## 安装与运行验证

- 本地持久插件在普通工作区编写 bundle，交由 Harness 支持的安装管理入口处理 profile；不直接拼写 profile 的依赖或 patch 来模拟安装。`plugin_manager` 仅在实际可调用时使用；否则查当前 `dsh plugin` CLI 的帮助与文档，确认支持路径。
- 不在 `$DSH_HOME` 创建开发包或为安装手动运行 profile 目录内的 pnpm。Desktop 的安装资源可能在 `app.asar`，按上游提供的 Host 文件读取方式获取模板，不用 shell 强行读取包内文件。
- Harness 应用通过 `dsh` profile 启动。先确认是 source launch、built launch 还是 Desktop 内置运行时，不用临时 package bin 或自行拼出的 Node 应用代替真实启动路径。
- 将“源码已改”“产物已生成”“安装已保存”“运行时已应用”“用户操作已验证”分开确认。读取安装结果中的应用状态和 warnings；需要重启或被高优先级 patch 覆盖时，不能报告功能已生效。
- 校验工具/服务行为、持久化结果、错误路径与卸载。UI 改动查看真实 Harness 页面，不能用 mock 页面截图替代；preset 改动在新会话验证，因为已有会话可能继续使用旧 revision。

## 文档治理

- 每次插件开发、复核返修或故障修复收尾后，按最终源码、有效配置、测试和运行证据更新受影响的 README、配置说明、运维流程与限制；复核通过后再核对文档是否仍准确。
- 文档描述当前行为，不追加阶段进度、迭代记录或把实施/复核报告当作使用说明。已完成且没有持续运维或审计用途的计划、报告、截图、日志和临时附件可以删除。
- 仍约束后续设计的决定、兼容要求和安全限制放在各自的现状文档中；对外破坏性变更按 `dsh-create-upgrade-guide` 记录。
- 移动或删除文档时同步修复所有入口和本地链接，并运行项目提供的文档检查；对文档中保留的命令，按目标环境实际运行或说明其验证前提。

## 选择检查并交付

按当前仓库 `docs/testing.md` 和 `dsh-pre-push-checks` 选择覆盖改动的最小证据，不默认运行完整仓库套件。产品可见能力需要实际 Loader composition 的非单元验证；涉及并发、定时器和清理的测试参考 `dsh-ci-test-reliability`，使用状态信号或可控屏障。

Harness TypeScript 改动完成时，在最新 `build:artifacts` 后运行 `build:check`，或运行 `build`；不要把仅包编译当作测试与脚本类型也通过。模型/产品输出更新所属 recorded-session snapshot，UI 另做真实渲染验证；外部本地 bundle 则运行其实际定义的检查与 Harness 安装冒烟，不照搬不可用的仓库命令。

代码变更同步受影响的 README/JSDoc；持久类型按仓库规则确认。交付时说明改动、实际生效环境、已执行的验证及限制。仅设计、仅文档或仅源码修改分别报告实际结果，未运行的检查不算通过。

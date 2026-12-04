# 上游 skill 与文档入口

## 路径与版本

下面链接指向本机默认 checkout `/Users/chelaile/IdeaProjects/deepseek-harness`。任务在其他 checkout 或 worktree 中进行时，将路径替换为该根目录，读取它的最新文件；不要混用不同 checkout 的规则或将这里的说明视为固定 API。

已安装 Harness 的行为以该运行版本的 inspection、包 README、类型和实现为依据。创造模式通过 `@deepseek-ai/dsh-agent-preset` 包携带下列四个 skill；包位置从实际解析结果取得，不猜 profile 的 `node_modules`。无法读取必需资料时，先定位对应源码或安装包；仍不可获得则报告具体缺口，不凭记忆实施依赖该 API 的操作。

## 创造模式提供的四个 skill

| 入口 | 何时读取 | 继续按需读取 |
| --- | --- | --- |
| [cordis-plugin-development](/Users/chelaile/IdeaProjects/deepseek-harness/packages/preset/agent-preset/skills/cordis-plugin-development/SKILL.md) | 新插件、bundle、安装、启停、工具、页面与实际运行故障 | `references/host-plugin.md`：包、导出、locale/icon、配置保存和安装；`references/practices.md`：扩展点、上下文、状态与性能 |
| [cordis-composition-reference](/Users/chelaile/IdeaProjects/deepseek-harness/packages/preset/agent-preset/skills/cordis-composition-reference/SKILL.md) | 编写或排查 Loader patch、group、`disabled`、`isolate`、`!!js` | `references/packages.md`：按关键词搜索实际可用插件；不要全量加载包目录表 |
| [editing-cordis-compositions](/Users/chelaile/IdeaProjects/deepseek-harness/packages/preset/agent-preset/skills/editing-cordis-compositions/SKILL.md) | 新建或修改 preset、决定 Host 与 preset 放置位置 | 对应版本的 agent-preset README 与已有声明；覆写会替换完整 config |
| [agent-experience](/Users/chelaile/IdeaProjects/deepseek-harness/packages/preset/agent-preset/skills/agent-experience/SKILL.md) | 工具名称、描述、schema、system prompt、skill 与上下文设计 | 控制初始上下文，显式发现细节，返回有界结果与继续读取入口 |

`cordis-plugin-development` 的其他参考文件相对于其自身目录解析：

- `references/ui-plugin.md`：Client manifest、lazy factory、slots、样式与资源所有权。
- `references/user-actions.md`：UI 与 tool 共用业务操作，区分用户专属授权动作。
- `references/verification.md`：真实页面验证、无法浏览器验证时的证据限制。
- `references/mcp-bundle.md`：使用配置 bundle 接入 MCP。
- `templates/decoration/`、`templates/mcp/`：需要对应类型的模板时读取，复制进工作区后修改；不直接安装上游模板目录。

## 按修改面选择的仓库 skill

这些 skill 补充源码开发、审查与发布要求。只读取本次修改涉及的规则；专项审计 skill 的范围与结论要求不等于所有改动都要进行完整审计。

| 修改面 | 入口 |
| --- | --- |
| 预期错误、恢复、重试、后台任务和可见错误报告 | [dsh-error-handling](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-error-handling/SKILL.md) |
| Cordis 所有权、共享状态、卸载与依赖释放审查 | [cordis-styling-nitpicking](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/cordis-styling-nitpicking/SKILL.md) |
| Session 派生状态、恢复、checkpoint 与增量投影 | [dsh-session-projection](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-session-projection/SKILL.md) |
| 页面、布局、控件、主题、交互与真实渲染 | [dsh-client-ui-ux](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-client-ui-ux/SKILL.md)；涉及窄屏、触摸和焦点时增加 [dsh-responsive-ui](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-responsive-ui/SKILL.md) |
| 并发、时间、进程、端口、数据库和异步清理测试 | [dsh-ci-test-reliability](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-ci-test-reliability/SKILL.md) |
| 性能调查、扫描或渲染优化 | [dsh-speed-up-perf](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-speed-up-perf/SKILL.md) |
| 文档、README、JSDoc、prompt 和 UI 文案 | [dsh-prose-standard](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-prose-standard/SKILL.md)；Markdown 结构与双语规范同时读 [dsh-doc](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-doc/SKILL.md) |
| 对外可见的配置、API、持久数据和包入口破坏性变化 | [dsh-create-upgrade-guide](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-create-upgrade-guide/SKILL.md) |
| 选择验证命令、推送前检查与完成声明 | [dsh-pre-push-checks](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-pre-push-checks/SKILL.md) |
| PR 审查、创建或更新描述 | [dsh-code-review](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-code-review/SKILL.md)、[dsh-pr-description](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-pr-description/SKILL.md) |
| 产品可见 GUI PR 的演示证据 | [record-browser-gif](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/record-browser-gif/SKILL.md) |
| 官方插件图标和预览 artwork | [dsh-official-plugin-artwork](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-official-plugin-artwork/SKILL.md)；本地插件展示资源按 Host 插件参考执行 |
| 添加或整理有长期决策价值的 Agent Note | [dsh-archive-agent-notes](/Users/chelaile/IdeaProjects/deepseek-harness/.agents/skills/dsh-archive-agent-notes/SKILL.md) |

## 查机制与调用规范

从以下文档进入具体领域，避免用相似插件的旧代码替代当前接口说明：

- [AGENTS.md](/Users/chelaile/IdeaProjects/deepseek-harness/AGENTS.md) 与 [packages/AGENTS.md](/Users/chelaile/IdeaProjects/deepseek-harness/packages/AGENTS.md)：全局与包内约束，继续查更具体目录规则。
- [架构](/Users/chelaile/IdeaProjects/deepseek-harness/docs/architecture.md)、[扩展 cookbook](/Users/chelaile/IdeaProjects/deepseek-harness/docs/cookbook/extension-cookbook.md)：能力归属、应用启动与扩展点。
- [Cordis primer](/Users/chelaile/IdeaProjects/deepseek-harness/docs/cordis-primer.md)、[防御模式索引](/Users/chelaile/IdeaProjects/deepseek-harness/docs/defensive-patterns/README.md)：注册、事件与生命周期规则。
- [添加工具](/Users/chelaile/IdeaProjects/deepseek-harness/docs/cookbook/adding-a-tool.md)、[设置卡片](/Users/chelaile/IdeaProjects/deepseek-harness/docs/cookbook/adding-a-settings-card.md)：模型呈现、Host 操作与配置 UI。
- [测试政策](/Users/chelaile/IdeaProjects/deepseek-harness/docs/testing.md)、[开发与构建](/Users/chelaile/IdeaProjects/deepseek-harness/docs/development.md)：证据类型、source/artifact 区分及检查依赖。

原始 DSH skill 的工具名和权限语境属于 Harness。只有 Codex 实际暴露相应工具时才直接调用；已有用户授权优先，不能因为引用文档中出现 approval 就重复索要已经具备的授权。

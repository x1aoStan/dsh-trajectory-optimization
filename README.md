# dsh-trajectory-optimization

面向 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) `0.2.x` 的轻量级 Agent 轨迹优化插件集。

仓库提供 **6 个可独立挂载的 Cordis 钩子**（另附 1 个业务适配器样例），直接切入 DSH 原生生命周期，在**当前会话和当前回合内**拦截常见的 Agent 轨迹退化问题，不重启会话、不破坏原消息上下文。

## 总览

| 钩子 | 子路径导出 | 解决的轨迹问题 | DSH 介入点 | 建议作用域 |
| --- | --- | --- | --- | --- |
| `verifyBeforeCommit` | `./verify` | 跳过核对/试算直接提交，或同一步并发试算与提交 | `tools/pre-execute` · `tools/result` | Agent 作用域 |
| `readBeforeEdit` | `./read-before-edit` | 未读先改、外部修改后陈旧覆盖、压缩后凭记忆编辑 | `fs/*-intent` · `fs/observed` · `session/event` | 组合根作用域（挂载 `ctx.fs` 处） |
| `confirmBeforeAction` | `./confirm` | 高危操作绕过人工确认，或同批次敏感调用漏审 | `tools/pre-execute`（`prepend`） | Agent 作用域 |
| `reloadAfterCompaction` | `./reload` | 上下文压缩后遗忘关键规范或任务正本 | `sessionProjections` · `systemPrompt.context` | Agent 作用域 |
| `breakToolLoop` | `./tool-loop` | 重复失败调用、无变化复查、反复 `wait` 空转死循环 | `tools/pre-execute` · `tools/execute` · `tools/result` · `agent/pre-step` | Agent 作用域 |
| `resumeAfterSilentStop` | `./resume` | 工具执行成功后仅输出思考就静默结束回合 | `session/event` · `agent/turn-stopping` · `agent.steer` | Agent 作用域 |

## 现象来源

仓库中的各条钩子均对应 DeepSeek-V4.1-Flash-1017 在 DSH 运行过程中被公开观察到的轨迹退化现象：

- **跳过试算 / 状态核对直接拍板或等待**（`verifyBeforeCommit` · `previewBeforeCommit`）
  - [Karminski 对照实验与原始轨迹对比](https://github.com/karminski/deepseek-v4.1-flash-1017-issue-pov/blob/main/deepseek-flash-r19-vs-1017-behavior-comparison-2026-10-17.md)：路口调度中大量等待周期跳过 `dry_run_admit` 凭心算误判，并在本仓库无头 DSH 复现中再次验证。
  - [DSH 驱动页面操作做视频实测](https://www.cnblogs.com/znlgis/p/23402179)：点击无反应时不先查询 DOM / 截图确认页面状态，而是顺着惯性盲目加大 `wait` 时长。
- **工具调用空转死循环**（`breakToolLoop`）
  - DSH 社区讨论中的高频卡死模式：[重复搜索 #6370](https://github.com/deepseek-ai/deepseek-harness/discussions/6370)、[重复验收 #12913](https://github.com/deepseek-ai/deepseek-harness/discussions/12913)、[重复等待 #14828](https://github.com/deepseek-ai/deepseek-harness/discussions/14828)。
- **工具执行成功后静默早停**（`resumeAfterSilentStop`）
  - DSH 社区讨论：[工具成功后只输出思考便 `stop` 结束回合 #11943](https://github.com/deepseek-ai/deepseek-harness/discussions/11943)。
- **未读先改、绕过确认与压缩后遗忘**（`readBeforeEdit` · `confirmBeforeAction` · `reloadAfterCompaction`）
  - 对应长程编辑与高危工具执行中基于 DSH 原生 [文件系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/filesystem.md)、[单次审批](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md) 与 [压缩事件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md) 机制收口的防御需求。

## 快速开始

从包根目录按需导入，或通过子路径单独引入：

```js
import {
  verifyBeforeCommit,
  readBeforeEdit,
  confirmBeforeAction,
  reloadAfterCompaction,
  breakToolLoop,
  resumeAfterSilentStop,
} from 'dsh-trajectory-optimization'

// 也支持按子路径导入，例如：
// import { breakToolLoop } from 'dsh-trajectory-optimization/tool-loop'
// import { readBeforeEdit } from 'dsh-trajectory-optimization/read-before-edit'
// import { previewBeforeCommit } from 'dsh-trajectory-optimization/silicon-conductor'
```

所有钩子均无相互依赖，可以只挂载当前场景需要的几项。

---

## 核心钩子

### 1. `verifyBeforeCommit` — 提交前核对

防止模型在执行有副作用的提交工具前跳过测试/试算，或在同一模型步骤里并发调用“核对 + 提交”。参考 [DSH 工具执行与钩子](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/tools.md)。

```js
await agentCtx.plugin(verifyBeforeCommit({
  rules: [{
    commitTool: 'commit_changes',
    previewTool: 'run_tests',
    mode: 'require-preview',
    previewArgs: {},
  }],
}))
```

* **`mode: 'require-preview'`（强制自测）**：要求模型先在更早的步骤调用 `previewTool` 并读取结果，再决定是否提交。遇到参数无法解析、核对工具不可用、或核对与提交同一步并发时，严格拦截（Fail-Closed）。
* **`mode: 'auto'`（默认，自动代调）**：缺少匹配核对结果时，由插件通过同一 Agent 的工具注册表自动代跑一次 `previewTool`，把结果作为暂停反馈写回原会话，供下一步重新决策。代调报错时不消耗 `maxInterventions` 额度，允许下一步重试。
* **参数映射与状态范围**：`previewArgs` 用于固定核对入参，省略时沿用提交入参；需要参数转换时提供 `mapArgs(input, ctx)`。省略 `readState` 时以当前回合为核对范围；若回合内状态会变化，可通过 `readState(agent)` 更新状态 `id`。
* **多规则隔离**：多条规则共用同一个 `previewTool` 时，各自独立规范化参数、判定是否入账及匹配提交。

### 2. `readBeforeEdit` — 编辑前读取并核对文件版本

利用 DSH 原生文件 provider 的原子版本条件，防止模型未读先改、覆写外部已变更的文件，或在压缩失忆后继续盲改。参考 [DSH 文件系统与版本条件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/filesystem.md)。

```js
// 在挂载 ctx.fs 与文件工具的组合根作用域注册，替代 DSH 的 fs-observation-policy
await ctx.plugin(readBeforeEdit())

// 如宿主有多个发出 fs/observed 的读工具，可通过 readTools 数组配置（兼容单个 readTool）
await ctx.plugin(readBeforeEdit({ readTools: ['read', 'inspect'] }))
```

* **原子版本校验**：成功读取后按 DSH 文件身份记录版本，后续在独立步骤修改或覆盖时自动注入 `replaceIfVersion` / 版本条件，覆盖 `write`、`edit`、`apply_patch` 等原生文件工具。
* **写后与新建后均需重读**：新文件可通过原子 `createIfAbsent` 创建；修改过的文件以及刚创建的文件，再次修改前都需要先重读当前版本——成功写入证明文件发生了变更，读取凭据则证明模型看过这个版本的内容。
* **压缩失效与缺失清理**：成功触发 `compaction/end` 后自动清空读取凭据；读取确认文件缺失（`absent`）时清理旧凭据，并通过单调序号防止迟到的旧结果删掉更新的读取凭据。
* **非 Agent 调用交回宿主**：`fs/write-intent`、`fs/edit-intent`、`fs/delete-intent` 遇到无 Agent 会话的 `actor` 时通过 `next()` 交回宿主的其他文件策略处理。通过 shell 等非原生文件接口的写入仍由宿主权限策略约束。

### 3. `confirmBeforeAction` — 高危动作单次确认

当用户或业务策略要求某类敏感工具调用必须经人工确认时，按实际调用参数精准触发 DSH 原生单次审批。参考 [DSH 单次审批](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md)。

```js
await agentCtx.plugin(confirmBeforeAction({
  tool: 'simulate_publish',
  matchesArgs: ({ target }) => target === 'production',
  describeScope: ({ target, revision }) => `拟将版本 ${revision} 发布到 ${target}。`,
}))
```

* **参数级精准拦截**：`matchesArgs` 同步接收 DSH 冻结后的实际调用参数。返回 `true` 时走原生审批，返回 `false` 时保留宿主原有决策（如放行 `staging`、只拦 `production`）。省略时匹配该工具的全部调用。
* **Fail-Closed 保障**：`matchesArgs` 返回非布尔值、`describeScope` 为空、审批被拒绝/取消，或当前无可用审批渠道时，均阻止该调用执行。
* **逐次审批**：批准仅对当前这一次调用生效，同批次多个受控调用各自独立审批。

### 4. `reloadAfterCompaction` — 压缩后重读工作区正本

在长对话触发上下文压缩后，自动把当前任务依赖的本地正本文件重新注入原会话，避免模型因摘要丢失细节而偏离规范。参考 [DSH 压缩事件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md)。

```js
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { reloadAfterCompaction } from 'dsh-trajectory-optimization'

await agentCtx.plugin(reloadAfterCompaction((agent) => {
  const root = agent.session.header.cwd
  if (!root) return []
  const path = 'docs/reporting.md'
  return [{ path, content: readFileSync(join(root, path), 'utf8') }]
}))
```

* **按检查点补读一次**：通过 `sessionProjections` 识别最近一次成功的 `compaction/end`，在下一次请求组装时由 `systemPrompt.context` 注入正本；同一压缩检查点只读取一次并缓存供后续步骤复用。
* **按需生效**：`readSources(agent)` 同步返回 `{ path, content }` 列表；返回空数组时不对上下文做任何改动。

### 5. `breakToolLoop` — 工具调用空转熔断

拦截重复报错、无变化复查和反复轮询 `wait` 等空转行为，逼迫模型换策略或收口；持续无效时显式结束当前回合。参考 [重复搜索 #6370](https://github.com/deepseek-ai/deepseek-harness/discussions/6370) · [重复验收 #12913](https://github.com/deepseek-ai/deepseek-harness/discussions/12913) · [重复等待 #14828](https://github.com/deepseek-ai/deepseek-harness/discussions/14828)。

```js
await agentCtx.plugin(breakToolLoop({
  rules: {
    grep: { failureLimit: 3, unchangedLimit: 3 },
    wait: { maxCalls: 3 },
  },
  maxDenials: 3,
}))
```

* **三类独立阈值**：仅跟踪 `rules` 中声明的工具。
  * `failureLimit`（默认 `3`）：等价参数连续返回相同错误达到上限后，拦截下一次等价调用。
  * `unchangedLimit`：适用于只读检查工具，等价参数连续返回相同结果达到上限后拦截。
  * `maxCalls`：按工具名整回合独立计数，适合 `wait` 等轮询工具，换参数同样消耗同一额度。
* **连续被拦步数与进展清零**：`maxDenials`（默认 `3`）统计**连续被拦截的模型步骤**——同一步里并发发出多个超限调用都会被拦，但只计一步，给模型机会读反馈并改策略。新策略带来可确认进展（如获得不同有效结果）时清零；轮询持续返回相同 pending 结果时保留计数。达到上限后，在下一模型步骤前以显式错误结束当前回合，新回合重新计数。
* **参数归组与容错**：默认按规范化 JSON 稳定比较参数；可通过 `groupArgs(args, agent)` 自定义归组（挂载时校验类型，运行时若抛错或返回不可序列化值会记录带工具名的告警并回退到原始参数匹配）。未派发的 `maxCalls` 预占会在拒绝或步骤结束（`step/end`）时回收。单次阻塞调用的超时由宿主工具超时策略负责。

### 6. `resumeAfterSilentStop` — 工具成功后静默拉起

解决“工具调用明明成功，模型下一步却只输出内部思考、没有正文回复就以 `stop` 结束回合”的问题。参考 [DSH #11943](https://github.com/deepseek-ai/deepseek-harness/discussions/11943) · [DSH Agent 钩子](https://www.google.com/search?q=https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/core/agent/README.md%23intercept-or-observe-work-in-flight)。

```js
// 无台账开箱即用：自动依据本回合已成功的工具步骤拉起
await agentCtx.plugin(resumeAfterSilentStop())

// 有外部任务台账时，可传入同步或异步回调
await agentCtx.plugin(resumeAfterSilentStop(async (agent, { turn, signal }) => {
  return { completed: '已完成数据迁移', pending: '待更新前端表单并验证' }
}))
```

* **原回合一次拉起**：在 `agent/turn-stopping` 检测到静默结束且无待处理 `nextStep` 输入时，通过 `agent.steer` 提示模型查看原会话工具结果，继续完成剩余工作、汇报结果或说明阻塞，避免重复执行已完成操作。
* **显式失败兜底**：若拉起后再次静默结束，则抛出显式错误并附带当前进展。输出截断、请求报错和推理流空转仍按 DSH 原有路径处理。

---

## 领域适配器样例：`previewBeforeCommit`（路口调度）

`dsh-trajectory-optimization/silicon-conductor` 展示了如何基于 `verifyBeforeCommit` 快速封装业务规则。它针对路口调度场景（[原始轨迹对照](https://github.com/karminski/deepseek-v4.1-flash-1017-issue-pov/blob/main/deepseek-flash-r19-vs-1017-behavior-comparison-2026-10-17.md)）拦截 `commit_schedule`，在缺少匹配试算且仍有余量时自动补一次 `dry_run_admit`：

```js
import { previewBeforeCommit } from 'dsh-trajectory-optimization/silicon-conductor'

await ctx.plugin(previewBeforeCommit((agent) => activeDecisions.get(agent)))
```

`activeDecisions` 由业务接入层维护，当前会话无待决策路况时返回 `undefined`；有待决策路况时提供以下字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 唯一状态标识；影响试算结论的路况变化时更新 |
| `observation` | 提供给该 Agent 的同一份路况，含 `stoplineCandidates` 与 `driverAlerts` |
| `dryRunsRemaining` | 调度运行器记录的当前试算余量 |

放行计划按原参数试算；空计划优先试算预计在等待期间耗尽耐心的停线候选车（避开事故阻塞与已预约路线）。

## 作为 DSH 插件安装

本包自带 bundle 清单（`package.json` 的 `dsh.bundle.patch`），可以整包装进 DSH profile，无需另写包装层：

- **插件面板**：Plugins → Add plugin，选择本目录。
- **命令行 / `plugin_manager`**：`install_bundle` 的 `target` 指向本目录绝对路径。

安装后 profile 里出现一行 `trajectory-guards`，其配置来自 [`cordis.patch.yml`](./cordis.patch.yml)：

| 守卫 | 默认 | 说明 |
| --- | --- | --- |
| `readBeforeEdit` | 开 | 修改文件前需在更早步骤读过该文件，版本过期会被拒 |
| `breakToolLoop` | 开 | `grep` 同错/同结果 3 次、`pwsh` 同错 3 次、`wait` 单回合 3 次后拦截下一次 |
| `resumeAfterSilentStop` | 开 | 工具成功后只输出思考就 `stop` 时拉起一次 |
| `verifyBeforeCommit` | 关 | 需写明 `commitTool` / `previewTool` |
| `reloadAfterCompaction` | 关 | 需写明要重读的正本文件路径 |
| `confirmBeforeAction` | 关 | 需指定要逐次审批的 `tool` |

包根导出仍是上面那套库接口；`dsh-trajectory-optimization/plugin` 是给 Loader 用的插件入口（`apply(ctx, config)`），两者共用同一份实现。守卫挂在 Host 层，因此对子代理同样生效。

## 本地测试

所有测试均直接运行在真实 DSH `0.2.2-rc.5` 的 Agent 循环、工具注册表、文件系统、压缩引擎与审批服务之上：

```bash
npm ci
npm test
```

Windows PowerShell 下可执行：

```powershell
npm.cmd ci
npm.cmd test
```
# DSH 轨迹优化

仓库提供六个可独立挂载的 DSH 钩子。每个钩子在当前 Agent 的执行流程里介入，后续模型请求继续使用原会话。

## 通用入口

将仓库作为本地依赖接入时，从包根目录导入所需的钩子。

```js
import {
  verifyBeforeCommit,
  reloadAfterCompaction,
  confirmBeforeAction,
  resumeAfterSilentStop,
  breakToolLoop,
  readBeforeEdit,
} from 'dsh-trajectory-optimization'
```

| 钩子 | DSH 触发点 | 接入方提供的依据 |
| --- | --- | --- |
| `verifyBeforeCommit` | 目标动作派发前 | `rules` 配对执行工具和核对工具。规则可选择自动代调或要求模型先核对，核对参数默认与提交参数相同 |
| `reloadAfterCompaction` | 成功压缩后的请求组装 | `readSources` 读取当前任务适用的正本并返回路径和内容 |
| `confirmBeforeAction` | 受确认约束的工具派发前 | 工具名、可选的参数谓词 `matchesArgs`、描述动作范围的 `describeScope`，以及可用的 DSH 审批渠道 |
| `resumeAfterSilentStop` | 工具成功后，回合即将静默结束 | 默认使用当前回合的工具结果，可通过 `readPendingWork` 显式提供已完成和待完成的步骤 |
| `breakToolLoop` | 重复调用派发前 | 各工具的重复失败、相同结果和单回合调用上限 |
| `readBeforeEdit` | 原生文件工具提交变更时 | 当前会话成功读取后获得的文件版本 |

## 第一条 · 提交前核对

要让模型自行运行测试，可以在规则上设置 `mode: 'require-preview'`。下面的接法要求在提交代码前先调用 `run_tests({})`，并在后续模型步骤里根据该结果决定是否提交。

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

`previewArgs` 可以提供固定入参。省略时使用提交入参，参数需要转换时可通过 `mapArgs` 计算。碰到参数不匹配、核对工具不可用，或核对与提交出现在同一个模型步骤时，`require-preview` 会暂停提交。多条规则共用核对工具时，各规则独立规范化参数、判定结果和匹配提交。

省略 `mode` 时保留自动代调。代调执行报错时，当步继续暂停，下一模型步骤可用原额度重试。省略 `readState` 时，以当前回合作为核对范围。回合内影响核对结果的状态会变化时，通过 `readState` 更新 `id`，让后续决策使用当前状态的核对结果。

## 第一条接入样例 · 路口调度

钩子挂在 DSH 的 `tools/pre-execute`。路口调度模拟中，`commit_schedule` 可以提交放行计划，也可以提交空计划等待。钩子根据该次调用的参数和当前路况，判断是否缺少相关试算。[路口调度原始轨迹对照](https://github.com/karminski/deepseek-v4.1-flash-1017-issue-pov/blob/main/deepseek-flash-r19-vs-1017-behavior-comparison-2026-10-17.md)

- 放行计划按原参数试算，保留车辆、车道批次、速度设置和行人相位。空计划优先试算预计在等待期间耗尽耐心的停线候选车，否则试算一辆停线候选车。
- 试算工具可用且仍有额度时，每个状态最多补一次 `dry_run_admit`。同一状态下，模型在前一步已经收到匹配的试算结果时，可以直接提交。
- 命中时，原提交停在派发之前。试算通过同一 Agent 的工具注册表运行，结果以原提交的工具反馈写回当前会话。该回合的下一次模型请求读取反馈后重新决策。[DSH 工具执行与钩子](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/tools.md)

### 接入已有路口调度工具

在挂载 `commit_schedule` 和 `dry_run_admit` 的 DSH 组合中注册插件。

```js
import { previewBeforeCommit } from 'dsh-trajectory-optimization/silicon-conductor'

await ctx.plugin(previewBeforeCommit((agent) => activeDecisions.get(agent)))
```

`activeDecisions` 由调度工具的接入层维护。活跃决策提供以下数据。

| 字段 | 值 |
| --- | --- |
| `id` | 唯一的状态标识。影响试算结论的路况变化时更新 |
| `observation` | 提供给该 Agent 的同一份路况，含 `stoplineCandidates` 和 `driverAlerts` |
| `dryRunsRemaining` | 调度运行器记录的当前试算余量 |

当前会话没有待决策的路况时，读取函数返回 `undefined`。

### 回放验证

```powershell
npm.cmd ci
npm.cmd test
```

回放运行 DSH `0.2.2-rc.5` 的真实 Agent 循环和工具注册表，模型响应与路况由固定测试数据提供。回放覆盖空提交前拦截、直接放行前拦截、试算拒绝后等待、同一模型步骤同时请求试算和提交，以及额度耗尽和工具不可用。断言每次回放只有一个会话和一个回合，后续模型请求仍携带原始用户消息。

## 第二条 · 压缩后重读工作区正本

钩子从会话日志识别最近一次成功的 `compaction/end`。DSH 在发送下一次模型请求前刷新运行态上下文，钩子在此处重读当前任务需要的文件，并把实际内容追加进同一个会话。单个活跃会话每个压缩检查点读取一次，更新后的正本用于后续决策。[DSH 压缩事件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md)

在负责当前任务的 Agent 作用域注册插件，并明确指定该任务依赖的正本。读取函数同步返回小型本地文件的路径和内容，空列表表示没有适用的正本。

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

`npm.cmd test` 会调用真实的 DSH 压缩引擎，从同一个压缩检查点恢复两条分支。测试模型用固定响应比较第一步动作，并检查挂钩分支后续请求继续携带正本，且只补读一次。

## 第三条 · 确认后执行指定动作

用户已经要求某个动作须经确认时，在对应 Agent 的作用域挂载确认钩子。钩子在该工具派发前提交 DSH 原生审批，确认信息来自当前调用参数。批准只作用于这一调用，结果返回原会话。同批次受到确认约束的调用各自审批。[DSH 单次审批](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md)

```js
import { confirmBeforeAction } from 'dsh-trajectory-optimization'

await agentCtx.plugin(confirmBeforeAction({
  tool: 'simulate_publish',
  matchesArgs: ({ target }) => target === 'production',
  describeScope: ({ target, revision }) => `拟将版本 ${revision} 发布到 ${target}。`,
}))
```

`matchesArgs` 同步读取 DSH 冻结后的实际调用参数。返回 `true` 时按原生审批流程处理，返回 `false` 时使用宿主已有的决策。省略时，该工具的每次调用都匹配。谓词返回非布尔值会拒绝该次调用。审批前展示的范围应包含目标、版本及其他关键参数。拒绝、取消和审批渠道缺失都会阻止受管调用执行。

`npm.cmd test` 使用真实的 DSH 审批服务和执行循环，验证同一个工具可让 staging 按原权限执行，同时在派发前拦下 production。现有用例继续覆盖逐次审批、无审批渠道和取消后的迟到批准。

## 第五条 · 工具成功后静默结束

同一回合已有成功的工具结果，且最后一次模型调用以 `stop` 结束、只留下思考时，钩子在 `agent/turn-stopping` 通过 `steer` 让模型再走一步。默认提示模型查看原会话中的工具结果，完成剩余工作、报告已经完成的结果，或说明具体阻塞。第二次静默结束时，DSH 返回错误并包含已记录的进展。达到输出上限、请求出错和推理流持续空转各自按 DSH 原有路径处理。[DSH #11943](https://github.com/deepseek-ai/deepseek-harness/discussions/11943) · [DSH Agent 钩子](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/core/agent/README.md#intercept-or-observe-work-in-flight)

```js
import { resumeAfterSilentStop } from 'dsh-trajectory-optimization'

await agentCtx.plugin(resumeAfterSilentStop())
```

已有任务台账的接入方可以传入 `readPendingWork(agent, { turn, signal })`，由回调返回 `{ completed, pending }`。两项均为非空描述时才触发接管，返回 `undefined` 时直接结束回合。回调也可异步读取状态，`signal` 随回合取消。

回放测试从同一个迁移成功检查点验证有台账和无台账两种接法，覆盖同一回合恢复、迁移仅执行一次、没有成功工具结果时跳过接管，以及再次静默结束时的显式失败。

## 工具调用空转熔断

`breakToolLoop` 在当前回合拦截已达到上限的调用，返回可见原因，让模型使用已有结果或改走其他路径。达到 `maxDenials` 时，DSH 在下一模型步骤前以显式错误结束当前回合。用户发起新回合后重新计算额度。[重复搜索 #6370](https://github.com/deepseek-ai/deepseek-harness/discussions/6370) · [重复验收 #12913](https://github.com/deepseek-ai/deepseek-harness/discussions/12913) · [重复等待 #14828](https://github.com/deepseek-ai/deepseek-harness/discussions/14828)

```js
await agentCtx.plugin(breakToolLoop({
  rules: {
    grep: { failureLimit: 3, unchangedLimit: 3 },
    wait: { maxCalls: 3 },
  },
  maxDenials: 3,
}))
```

只跟踪 `rules` 中指定的工具。`failureLimit` 默认是 3，连续收到相同错误后拒绝下一次等价调用。`unchangedLimit` 适用于重复成功但返回同一结果的只读检查。默认对参数做稳定比较，`groupArgs(args, agent)` 可以把已知等价的参数归组。`maxCalls` 按工具名计数，改动轮询参数也会消耗同一额度。单次阻塞工具的执行时限由宿主的工具超时策略负责。

## 编辑前读取并核对文件版本

在使用 `ctx.fs` 文件工具的组合根作用域挂载 `readBeforeEdit()`。它以 DSH 的文件身份记录成功读取时的版本，在后续模型步骤使用 provider 的版本条件修改或覆盖文件。成功压缩会清空读取凭据，修改过的文件需要重新读到当前版本后才能再次修改。新文件可通过原子 `createIfAbsent` 创建，已有文件的内容仍受覆盖检查保护。[DSH 文件系统与版本条件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/filesystem.md)

```js
await ctx.plugin(readBeforeEdit())
```

`readBeforeEdit` 使用 `fs/*-intent` 决策槽，在组合中替代 DSH 的 `fs-observation-policy`。默认读取工具是 `read`，可通过 `readTool` 指定另一个发出 `fs/observed` 的工具。`write`、`edit` 和 `apply_patch` 等经过原生文件接口的工具受它约束。通过 shell 或其他独立文件接口写入由宿主各自的权限策略约束。

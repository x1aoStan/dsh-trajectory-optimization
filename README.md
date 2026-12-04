# DSH 轨迹优化

仓库提供四个可独立挂载的 DSH 钩子。每个钩子在当前 Agent 的执行流程里介入，后续模型请求继续使用原会话。

## 通用入口

将仓库作为本地依赖接入时，从包根目录导入所需的钩子。

```js
import {
  verifyBeforeCommit,
  reloadAfterCompaction,
  confirmBeforeAction,
  resumeAfterSilentStop,
} from 'dsh-trajectory-optimization'
```

| 钩子 | DSH 触发点 | 接入方提供的依据 |
| --- | --- | --- |
| `verifyBeforeCommit` | 目标动作派发前 | `rules` 配对执行工具和核对工具，`mapArgs` 从待执行参数得出核对入参。影响结论的状态在回合内可能变化时，通过 `readState` 提供状态标识和可用额度 |
| `reloadAfterCompaction` | 成功压缩后的请求组装 | `readSources` 读取当前任务适用的正本并返回路径和内容 |
| `confirmBeforeAction` | 受确认约束的工具派发前 | 用户已经约定的确认要求、特定工具名、根据实际入参描述动作范围的 `describeScope`，以及组合里可用的 DSH 审批渠道 |
| `resumeAfterSilentStop` | 工具成功后，回合即将静默结束 | `readPendingWork` 根据实际工作状态返回已完成和仍待完成的步骤 |

`verifyBeforeCommit` 省略 `readState` 时，以当前回合作为核对范围。回合内状态会变化的工作流应通过 `readState` 更新 `id`，让后续决策使用当前状态的核对结果。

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
  describeScope: ({ target, revision }) => `拟将版本 ${revision} 发布到 ${target}。`,
}))
```

接入层根据用户约定选择挂载时机和工具名。审批前展示的范围应包含目标、版本及影响动作的关键参数。接收确认使用组合里已挂载的 DSH 审批渠道。拒绝、取消和渠道缺失都会阻止执行。

`npm.cmd test` 使用真实的 DSH 审批服务和执行循环。模拟审批分别处理两个发布调用，并检查原回合等待期间的副作用、两次审批各自的调用 ID、取消后的迟到批准，以及无审批渠道时的结果。

## 第五条 · 工具成功后静默结束

同一回合已有成功的工具结果，且最后一次模型调用以 `stop` 结束、只留下思考时，钩子在 `agent/turn-stopping` 读取已完成和待办状态。接入方确认仍有待办后，钩子通过 `steer` 通知模型按现有权限继续，当前会话和回合一起保留。第二次静默结束且仍有待办时，回合以错误结束，错误信息包含已完成和待办两部分。达到输出上限、请求出错和推理流持续空转各自按 DSH 原有路径处理。[DSH #11943](https://github.com/deepseek-ai/deepseek-harness/discussions/11943) · [DSH Agent 钩子](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/core/agent/README.md#intercept-or-observe-work-in-flight)

```js
import { resumeAfterSilentStop } from 'dsh-trajectory-optimization'

await agentCtx.plugin(resumeAfterSilentStop((agent, { turn }) => {
  return verifiedWork.get(agent)?.get(turn)
}))
```

`verifiedWork` 由接入层根据工具结果和工作状态维护。对应回合有待办时返回 `{ completed, pending }`，两项均为非空描述。其余情况返回 `undefined`。回调也可异步读取状态，`signal` 随回合取消。

回放测试从同一个迁移成功检查点分出对照组和接管组。两组接收到相同的会话内容和工作状态，模型故障由固定响应提供。测试验证了静默结束、同一回合恢复、迁移仅执行一次，以及接管后仍无进展时的显式失败。

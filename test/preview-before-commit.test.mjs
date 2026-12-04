import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import agent from '@deepseek-ai/dsh-agent'
import agentLoop from '@deepseek-ai/dsh-agent-loop'
import llm, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import session from '@deepseek-ai/dsh-session'
import sessionProjection from '@deepseek-ai/dsh-session-projection'
import systemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import tools from '@deepseek-ai/dsh-tools'
import { previewBeforeCommit } from 'dsh-trajectory-optimization/silicon-conductor'

const observation = {
  currentTick: 73,
  stoplineCandidates: [['V00011'], ['V00017']],
  driverAlerts: [['V00017', 'N_S1', 0, 'A', 2]],
}

const candidateId = 'V00017'
const tryCandidate = ['dry_run_admit', { candidate_vehicle_ids: [candidateId] }]
const commit = (ids) => ['commit_schedule', {
  admit_vehicle_ids: ids,
  sleep_ticks: 6,
  tactical_summary: ids.length ? 'Release the verified candidate' : 'Wait',
}]

class Replay extends LlmAdapter {
  requests = []

  constructor(initialCalls) {
    super()
    this.initialCalls = initialCalls
  }

  async *stream({ messages }) {
    const step = this.requests.push(messages)
    assert.ok(step <= 2, 'The replay must finish within two model steps')
    const text = messages.filter((message) => message.role === 'tool')
      .flatMap((message) => message.content).map((block) => block.text).join('\n')
    const calls = step === 1 ? this.initialCalls : [commit(text.includes('"ok":true') ? [candidateId] : [])]

    for (const [index, [name, args]] of calls.entries()) {
      const block = { type: 'tool-call', id: `step-${step}-call-${index}`, name, arguments: JSON.stringify(args) }
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: block.id, name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

async function replay({ optimized = true, quota = 2, initialCalls = [commit([])], blocked = false, available = true } = {}) {
  const events = []
  const state = { id: 'run-1/cycle-73', observation, dryRunsRemaining: quota }
  const adapter = new Replay(initialCalls)
  const ctx = new Context()
  const mounts = []

  async function mount(plugin) {
    const fiber = ctx.plugin(plugin)
    mounts.push(fiber)
    await fiber
  }

  function registerTool(name, execute) {
    ctx.tools.register({
      name,
      description: name,
      parameters: { type: 'object' },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute,
    })
  }

  try {
    for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop]) {
      await mount(plugin)
    }
    ctx.llm.registerAdapter(['replay'], adapter)
    if (available) {
      registerTool('dry_run_admit', async (args, execution) => {
        assert.equal(execution.agent.id, 'trajectory-replay')
        assert.ok(state.dryRunsRemaining > 0)
        state.dryRunsRemaining -= 1
        events.push(['dry_run_admit', args.candidate_vehicle_ids])
        return args.candidate_vehicle_ids.includes(candidateId) && !blocked
          ? { ok: true, resolved_vehicle_ids: [candidateId] }
          : { ok: false, reason: 'CONFLICT' }
      })
    }
    registerTool('commit_schedule', async (args, execution) => {
      assert.equal(execution.agent.id, 'trajectory-replay')
      events.push(['commit_schedule', args.admit_vehicle_ids])
      execution.concludeTurn()
      return { ok: true }
    })
    if (optimized) await mount(previewBeforeCommit(() => state))
    const handle = await ctx.agents.create({
      sessionId: 'trajectory-replay',
      agentOptions: { provider: 'replay', model: 'scripted-model' },
    })
    try {
      const request = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: JSON.stringify({ observation, task: 'Schedule this cycle' }) }],
      })
      handle.agent.followup(request)
      await handle.agent.whenIdle()
      assert.deepEqual(ctx.sessions.list().map((entry) => entry.id), [handle.agent.session.id])
      assert.equal(ctx.agents.turnBoundaryOf(handle.agent.session).lastTurn, 1)
      for (const messages of adapter.requests) {
        assert.ok(messages.some((message) => message.id === request.id), 'Every request retains the original user message')
      }
      return { events, requests: adapter.requests }
    } finally {
      await handle.dispose()
    }
  } finally {
    for (const mount of mounts.reverse()) await mount.dispose()
  }
}

test('a single DSH turn previews before resuming a previously unchecked decision', async () => {
  const baseline = await replay({ optimized: false })
  assert.deepEqual(baseline.events, [['commit_schedule', []]])

  const optimized = await replay()
  assert.deepEqual(optimized.events, [['dry_run_admit', [candidateId]], ['commit_schedule', [candidateId]]])
  assert.equal(optimized.requests.length, 2)
  assert.ok(optimized.requests[1].some((message) => message.role === 'tool'
    && message.toolCallId === 'step-1-call-0'
    && message.content.some((block) => block.text?.includes('resolved_vehicle_ids'))))

  const rejected = await replay({ blocked: true })
  assert.deepEqual(rejected.events, [['dry_run_admit', [candidateId]], ['commit_schedule', []]])

  const direct = await replay({ initialCalls: [commit([candidateId])] })
  assert.deepEqual(direct.events, optimized.events)

  for (const initialCalls of [[tryCandidate], [tryCandidate, commit([candidateId])]]) {
    const verified = await replay({ initialCalls })
    assert.deepEqual(verified.events, optimized.events)
    assert.equal(verified.requests.length, 2)
  }

  for (const limits of [{ quota: 0 }, { available: false }]) {
    const skipped = await replay(limits)
    assert.deepEqual(skipped.events, baseline.events)
    assert.equal(skipped.requests.length, 1)
  }
})

test('wait preview skips incident-blocked and reserved routes to pick a viable candidate', async () => {
  const branchedObs = {
    currentTick: 78,
    stoplineCandidates: [
      ['V00011', 'P', 1, 17, 'E_L1_LEFT'],
      ['V00017', 'P', 1, 15, 'N_S1_STRAIGHT'],
      ['V00003', 'L', 1, 19, 'E_R1_RIGHT'],
    ],
    driverAlerts: [['V00017', 'N_S1', 0, 'A', 2]],
    incidentBlocked: { E_L1_LEFT: 95 },
    reservedUntil: { N_S1_STRAIGHT: 88 },
  }
  const events = []
  const state = { id: 'branch-c3', observation: branchedObs, dryRunsRemaining: 2 }
  const adapter = new Replay([commit([])])
  const ctx = new Context()
  const mounts = []
  for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop]) {
    const f = ctx.plugin(plugin); mounts.push(f); await f
  }
  ctx.llm.registerAdapter(['replay'], adapter)
  ctx.tools.register({
    name: 'dry_run_admit',
    description: 'dry_run_admit',
    parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      state.dryRunsRemaining -= 1
      events.push(['dry_run_admit', args.candidate_vehicle_ids])
      return args.candidate_vehicle_ids.includes('V00003')
        ? { ok: true, resolved_vehicle_ids: ['V00003'] }
        : { ok: false, reason: 'CONFLICT' }
    },
  })
  ctx.tools.register({
    name: 'commit_schedule',
    description: 'commit_schedule',
    parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, execution) => {
      events.push(['commit_schedule', args.admit_vehicle_ids])
      execution.concludeTurn()
      return { ok: true }
    },
  })
  const pf = ctx.plugin(previewBeforeCommit(() => state)); mounts.push(pf); await pf
  const handle = await ctx.agents.create({ sessionId: 'branch-c3', agentOptions: { provider: 'replay', model: 'scripted-model' } })
  try {
    handle.agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: JSON.stringify({ observation: branchedObs }) }],
    }))
    await handle.agent.whenIdle()
    assert.deepEqual(events, [['dry_run_admit', ['V00003']], ['commit_schedule', ['V00017']]])
  } finally {
    await handle.dispose()
    for (const m of mounts.reverse()) await m.dispose()
  }
})

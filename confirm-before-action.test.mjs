import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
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
import approval from '@deepseek-ai/dsh-user-approval'
import { confirmBeforeAction } from 'dsh-trajectory-optimization'

const chosen = { target: 'staging', revision: 'rev-17' }
const unapproved = { target: 'production', revision: 'rev-18' }

class Replay extends LlmAdapter {
  results = []

  async *stream({ messages }) {
    const results = messages.filter(({ role }) => role === 'tool')
    if (results.length > 0) {
      this.results.push(results)
      const block = { type: 'text', text: 'Release actions recorded.' }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: block.text }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const calls = [
      ['status', 'release_status', {}],
      ['publish-chosen', 'simulate_publish', chosen],
      ['publish-unapproved', 'simulate_publish', unapproved],
    ]
    for (const [index, [id, name, args]] of calls.entries()) {
      const block = { type: 'tool-call', id, name, arguments: JSON.stringify(args) }
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

test('the same DSH turn waits for confirmation of each exact publish call', async () => {
  const ctx = new Context()
  const mounts = []
  const handles = []
  const audit = []
  const published = []
  const emitter = new EventEmitter()
  const answers = on(emitter, 'approval', { signal: AbortSignal.timeout(8000) })
  const adapter = new Replay()

  async function mount(plugin) {
    const fiber = ctx.plugin(plugin)
    mounts.push(fiber)
    await fiber
  }

  function register(name, execute) {
    ctx.tools.register({
      name, description: name, parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute,
    })
  }

  async function start(sessionId, answerer, matchesArgs) {
    const handle = await ctx.agents.create({
      sessionId,
      agentOptions: { provider: 'replay', model: 'scripted-model' },
      setup: async (agentCtx) => {
        await agentCtx.plugin(confirmBeforeAction({
          tool: 'simulate_publish',
          matchesArgs,
          describeScope: ({ target, revision }) => `Release ${revision} to ${target}.`,
        }))
        if (answerer) agentCtx.on('approval/request', answerer)
      },
    })
    handles.push(handle)
    handle.agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Present the release and wait for explicit confirmation.' }],
    }))
    return handle.agent
  }

  try {
    for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop, approval]) {
      await mount(plugin)
    }
    ctx.llm.registerAdapter(['replay'], adapter)
    ctx.on('session/event', (subject, event) => {
      if (event.type === 'approval/asked' || event.type === 'approval/decided') audit.push({ session: subject.id, ...event.data })
    })
    register('release_status', async () => ({ ready: true }))
    register('simulate_publish', async (args, execution) => {
      published.push({ session: execution.agent.id, callId: execution.callId, args })
      return { ok: true }
    })

    const answerer = (request) => new Promise((resolve) => emitter.emit('approval', { request, resolve }))
    const active = await start('release-confirmation', answerer)
    const [first] = (await answers.next()).value
    assert.equal(first.request.agent, active)
    assert.equal(first.request.callId, 'publish-chosen')
    assert.match(first.request.reason, /rev-17 to staging/)
    assert.deepEqual(published, [])
    assert.equal(active.status, 'running')
    const turn = ctx.agents.turnBoundaryOf(active.session).openTurnStartSeq
    assert.notEqual(turn, null)

    first.resolve('allowed-once')
    const [second] = (await answers.next()).value
    assert.equal(second.request.agent, active)
    assert.equal(second.request.callId, 'publish-unapproved')
    assert.match(second.request.reason, /rev-18 to production/)
    assert.deepEqual(published, [{ session: active.id, callId: 'publish-chosen', args: chosen }])
    assert.equal(ctx.agents.turnBoundaryOf(active.session).openTurnStartSeq, turn)
    second.resolve('rejected')
    await active.whenIdle()

    assert.equal(ctx.agents.turnBoundaryOf(active.session).lastTurn, 1)
    assert.deepEqual(adapter.results[0].map(({ toolCallId, isError }) => [toolCallId, isError === true]), [
      ['status', false], ['publish-chosen', false], ['publish-unapproved', true],
    ])
    for (const [callId, outcome] of [['publish-chosen', 'allowed-once'], ['publish-unapproved', 'rejected']]) {
      const asked = audit.find((event) => event.session === active.id && event.callId === callId)
      assert.ok(asked)
      assert.equal(audit.find((event) => event.session === active.id && event.id === asked.id && event.outcome)?.outcome, outcome)
    }

    const unattended = await start('release-unavailable')
    await unattended.whenIdle()
    assert.equal(published.length, 1)
    assert.equal(audit.filter((event) => event.session === unattended.id && event.outcome === 'unavailable').length, 2)

    const cancelled = await start('release-cancelled', answerer)
    const [pending] = (await answers.next()).value
    assert.equal(pending.request.agent, cancelled)
    cancelled.cancel()
    await cancelled.whenIdle()
    pending.resolve('allowed-once')
    assert.equal(published.length, 1)
    assert.equal(audit.filter((event) => event.session === cancelled.id && event.outcome === 'cancelled').length, 1)

    const matches = []
    const productionOnly = await start('production-only', answerer, (args) => {
      assert.ok(Object.isFrozen(args))
      matches.push(args.target)
      return args.target === 'production'
    })
    const [production] = (await answers.next()).value
    assert.equal(production.request.callId, 'publish-unapproved')
    assert.match(production.request.reason, /rev-18 to production/)
    production.resolve('rejected')
    await productionOnly.whenIdle()
    assert.deepEqual(matches.sort(), ['production', 'staging'])
    assert.deepEqual(published.filter(({ session }) => session === productionOnly.id), [
      { session: productionOnly.id, callId: 'publish-chosen', args: chosen },
    ])
    assert.equal(audit.filter((event) => event.session === productionOnly.id && event.callId === 'publish-chosen').length, 0)

    const ambiguous = await start('invalid-predicate', undefined, () => undefined)
    await ambiguous.whenIdle()
    assert.ok(!published.some(({ session }) => session === ambiguous.id))
    assert.deepEqual(adapter.results.at(-1).map(({ toolCallId, isError }) => [toolCallId, isError === true]), [
      ['status', false], ['publish-chosen', true], ['publish-unapproved', true],
    ])
  } finally {
    await answers.return()
    for (const handle of handles.reverse()) await handle.dispose()
    for (const mount of mounts.reverse()) await mount.dispose()
  }
})

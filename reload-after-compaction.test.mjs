import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import agent from '@deepseek-ai/dsh-agent'
import agentLoop from '@deepseek-ai/dsh-agent-loop'
import compaction from '@deepseek-ai/dsh-compaction-basic'
import llm, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import session from '@deepseek-ai/dsh-session'
import sessionProjection from '@deepseek-ai/dsh-session-projection'
import systemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import tokenMeter from '@deepseek-ai/dsh-token-meter'
import tools from '@deepseek-ai/dsh-tools'
import { reloadAfterCompaction } from './reload-after-compaction.mjs'

const rule = 'Use the existing formatLabel function from src/labels.mjs.'
const resume = 'Finish the report renderer.'

class Replay extends LlmAdapter {
  requests = []

  async resolveModel(provider, id) {
    return { provider, id, name: id, context: { contextWindow: 16384 }, defaultMaxTokens: 256 }
  }

  async *stream({ messages, purpose }) {
    if (purpose === 'compaction') {
      const block = { type: 'text', text: 'The report renderer is still pending.' }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: block.text }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const text = messages.flatMap(({ content }) => content).map((block) => block.text ?? '').join('\n')
    this.requests.push(text)
    if (!text.includes(resume)) {
      const block = { type: 'text', text: 'Report preparation complete.' }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: block.text }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    const implementation = text.includes(rule) ? 'reuse_existing' : 'new_formatter'
    const block = {
      type: 'tool-call', id: `implement-${this.requests.length}`, name: 'implement_report',
      arguments: JSON.stringify({ implementation }),
    }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

test('forks from one real DSH compaction and reloads the source once before the first action', async () => {
  const ctx = new Context()
  const mounts = []
  const handles = []
  const replay = new Replay()
  const executed = []
  let reads = 0

  async function mount(plugin, config) {
    const fiber = ctx.plugin(plugin, config)
    mounts.push(fiber)
    await fiber
  }

  async function create(options) {
    const handle = await ctx.agents.create({
      ...options, agentOptions: { provider: 'replay', model: 'scripted-model' },
    })
    handles.push(handle)
    return handle.agent
  }

  async function run(subject, text) {
    subject.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await subject.whenIdle()
  }

  async function branch(source, sessionId, setup) {
    const fork = ctx.sessions.fork(source.session)
    return create({
      sessionId,
      seed: fork.snapshotEvents(),
      inheritedEventCount: fork.inheritedEventCount,
      meta: { isSeeded: true },
      setup,
    })
  }

  const workflow = reloadAfterCompaction(() => {
    reads += 1
    return [{ path: 'docs/reporting.md', content: rule }]
  })

  try {
    for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop, tokenMeter]) {
      await mount(plugin)
    }
    await mount(compaction, { auto: false, retainTokens: 32, headroomTokens: 512, maxTokens: 128 })
    ctx.llm.registerAdapter(['replay'], replay)
    ctx.tools.register({
      name: 'implement_report',
      description: 'Implement the report renderer',
      parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, execution) {
        executed.push([execution.agent.id, args.implementation])
        execution.concludeTurn()
        return { ok: true }
      },
    })

    const source = await create({
      sessionId: 'report-source',
      setup: async (agentCtx) => { await agentCtx.plugin(workflow) },
    })
    await run(source, `${rule}\n${'Earlier report design notes. '.repeat(280)}`)
    await run(source, 'Setup notes recorded. '.repeat(60))
    assert.equal(reads, 0)

    const [, firstUser, firstReply] = source.session.surface.nodes
    const inFlight = await branch(source, 'report-in-flight', async (agentCtx) => {
      await agentCtx.plugin(workflow)
      agentCtx.on('agent/pre-step', async ({ agent, signal }, next) => {
        await ctx.compaction.compactRegion(firstUser, firstReply, agent, signal)
        return next()
      })
    })

    const summary = await ctx.compaction.compactNow(source, new AbortController().signal)
    assert.ok(summary, 'DSH must commit a real compaction')
    assert.equal(reads, 0, 'No reload is needed until the next request')

    const baseline = await branch(source, 'report-baseline')
    const optimized = await branch(source, 'report-optimized', async (agentCtx) => { await agentCtx.plugin(workflow) })
    assert.equal(baseline.session.inheritedEventCount, optimized.session.inheritedEventCount)
    await run(baseline, resume)
    await run(optimized, resume)
    await run(optimized, resume)
    assert.deepEqual(executed, [
      ['report-baseline', 'new_formatter'],
      ['report-optimized', 'reuse_existing'],
      ['report-optimized', 'reuse_existing'],
    ])
    assert.equal(reads, 1)
    assert.equal(optimized.session.snapshotEvents().filter((event) => event.type === 'user/message'
      && event.data.source.sections?.some(({ name }) => name === 'trajectory:workspace-after-compaction')).length, 1)

    await run(inFlight, resume)
    assert.deepEqual(executed.at(-1), ['report-in-flight', 'reuse_existing'])
    assert.equal(reads, 2, 'A compaction during step preparation must reload before that same request')
  } finally {
    for (const handle of handles.reverse()) await handle.dispose()
    for (const mount of mounts.reverse()) await mount.dispose()
  }
})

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
import { resumeAfterSilentStop } from 'dsh-trajectory-optimization'

const task = 'Finish displaying the migrated data in the read-only UI.'
const completed = 'Data migration succeeded and the migrated data was inspected.'
const pending = 'Add the read-only selector.'

function toolCall(name) {
  return { type: 'tool-call', id: name, name, arguments: '{}' }
}

class Replay extends LlmAdapter {
  checkpoints = new Map()

  async *stream({ messages, sessionId }) {
    const toolResults = messages.filter(({ role }) => role === 'tool').map(({ toolCallId }) => toolCallId)
    const resumed = messages.some(({ source }) => source.kind === 'trajectory-silent-stop')
    const noTool = sessionId === 'no-tool'
    let block
    if (!toolResults.includes('migrate') && !noTool) block = toolCall('migrate')
    else if (!toolResults.includes('inspect') && !noTool) block = toolCall('inspect')
    else if (toolResults.includes('add_selector') || sessionId === 'visible') block = { type: 'text', text: 'The state is recorded.' }
    else if (resumed && ['optimized', 'default-optimized'].includes(sessionId)) block = toolCall('add_selector')
    else block = { type: 'reasoning', text: 'Write. Execute. Run. '.repeat(30) }

    if (!resumed && block.type === 'reasoning') this.checkpoints.set(sessionId, messages)
    if (resumed) {
      assert.ok(messages.some(({ content }) => content.some((item) => item.text === task)))
      assert.deepEqual(toolResults.slice(0, 2), ['migrate', 'inspect'])
      const { content } = messages.find(({ source }) => source.kind === 'trajectory-silent-stop')
      if (sessionId.startsWith('default-')) {
        assert.match(content[0].text, /A tool call in step 1 succeeded/)
        assert.match(content[0].text, /If the original task is complete, report the verified outcome/)
        assert.ok(!content[0].text.includes(pending))
      } else {
        assert.ok(content[0].text.includes(completed) && content[0].text.includes(pending))
      }
    }

    yield { type: 'block-start', index: 0, blockType: block.type }
    yield block.type === 'tool-call'
      ? { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      : { type: `${block.type}-delta`, index: 0, text: block.text }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: sessionId === 'limited' && block.type === 'reasoning'
      ? 'max-tokens' : block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
  }
}

test('recovers from a silent DSH stop in the original turn without replaying completed work', async () => {
  const ctx = new Context()
  const mounts = []
  const handles = []
  const replay = new Replay()
  const workspaces = new Map()
  const migrations = []
  const reads = []

  const workflow = resumeAfterSilentStop((subject, { turn }) => {
    reads.push([subject.id, turn])
    const state = workspaces.get(subject.id)
    if (state?.migrated && !state.selector && subject.id !== 'no-pending') return { completed, pending }
  })
  const defaultWorkflow = resumeAfterSilentStop()

  async function run(sessionId, seed, text, workflowToMount) {
    const handle = await ctx.agents.create({
      sessionId,
      seed: seed?.snapshotEvents(),
      inheritedEventCount: seed?.inheritedEventCount,
      meta: { isSeeded: Boolean(seed) },
      agentOptions: { provider: 'replay', model: 'scripted-model' },
      setup: async (agentCtx) => {
        if (workflowToMount) await agentCtx.plugin(workflowToMount)
      },
    })
    handles.push(handle)
    handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await handle.agent.whenIdle()
    return handle.agent.session.snapshotEvents()
  }

  function register(name, execute) {
    ctx.tools.register({
      name, description: name, parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute,
    })
  }

  const steering = (events) => events.filter((event) => event.type === 'user/message'
    && event.data.source.kind === 'trajectory-silent-stop')
  const outcome = (events) => events.findLast(({ type }) => type === 'turn/end').data.reason

  try {
    for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop]) {
      const fiber = ctx.plugin(plugin)
      mounts.push(fiber)
      await fiber
    }
    ctx.llm.registerAdapter(['replay'], replay)
    register('migrate', async (_args, execution) => {
      migrations.push(execution.agent.id)
      workspaces.get(execution.agent.id).migrated = true
      execution.concludeTurn()
      return { migrated: true }
    })
    register('inspect', async (_args, { agent: subject }) => {
      if (subject.id === 'default-failed-tool') throw new Error('The workspace could not be inspected')
      return { migrated: workspaces.get(subject.id).migrated }
    })
    register('add_selector', async (_args, { agent: subject }) => {
      const state = workspaces.get(subject.id)
      if (!state.migrated || state.selector) throw new Error('Unexpected workspace state')
      state.selector = { readOnly: true }
      return state.selector
    })

    workspaces.set('source', { migrated: false })
    const sourceEvents = await run('source', undefined, 'Migrate the data.')
    const checkpoint = sourceEvents.find(({ type }) => type === 'tool/result')
    const sourceSession = ctx.sessions.get('source')
    const initialWorkspace = { ...workspaces.get('source') }
    const branch = async (id, workflowToMount = workflow) => {
      const fork = ctx.sessions.fork(sourceSession, checkpoint.seq)
      workspaces.set(id, { ...initialWorkspace })
      return run(id, fork, task, workflowToMount)
    }

    const baseline = await branch('baseline', false)
    assert.equal(outcome(baseline).kind, 'completed')
    assert.deepEqual(workspaces.get('baseline'), { migrated: true })
    assert.equal(steering(baseline).length, 0)
    const baselineLast = baseline.findLast(({ type }) => type === 'assistant/message')
    assert.deepEqual(baselineLast.data.message.content.map(({ type }) => type), ['reasoning'])

    const optimized = await branch('optimized')
    assert.equal(outcome(optimized).kind, 'completed')
    assert.deepEqual(workspaces.get('optimized'), { migrated: true, selector: { readOnly: true } })
    assert.deepEqual(migrations, ['source'])
    assert.equal(steering(optimized).length, 1)
    const optimizedOwn = optimized.slice(checkpoint.seq + 1)
    assert.equal(optimizedOwn.filter(({ type }) => type === 'turn/start').length, 1)
    const requestContent = (id) => replay.checkpoints.get(id).map(({ role, content }) => [role, content])
    assert.deepEqual(requestContent('baseline'), requestContent('optimized'))

    const stalled = await branch('stalled')
    assert.equal(steering(stalled).length, 1)
    assert.equal(outcome(stalled).kind, 'error')
    assert.ok(outcome(stalled).error.message.includes(pending))
    assert.ok(outcome(stalled).error.message.includes(completed))

    const defaultOptimized = await branch('default-optimized', defaultWorkflow)
    assert.equal(outcome(defaultOptimized).kind, 'completed')
    assert.equal(steering(defaultOptimized).length, 1)
    assert.equal(defaultOptimized.slice(checkpoint.seq + 1).filter(({ type }) => type === 'turn/start').length, 1)
    assert.deepEqual(workspaces.get('default-optimized'), { migrated: true, selector: { readOnly: true } })
    assert.deepEqual(requestContent('baseline'), requestContent('default-optimized'))

    const defaultStalled = await branch('default-stalled', defaultWorkflow)
    assert.equal(steering(defaultStalled).length, 1)
    assert.equal(outcome(defaultStalled).kind, 'error')
    assert.match(outcome(defaultStalled).error.message, /tool call in step 1 succeeded/)
    assert.equal(steering(await branch('default-failed-tool', defaultWorkflow)).length, 0)

    for (const id of ['no-pending', 'visible', 'limited']) assert.equal(steering(await branch(id)).length, 0)
    assert.equal(steering(await run('no-tool', undefined, task, defaultWorkflow)).length, 0)
    assert.deepEqual(reads, [['optimized', 2], ['stalled', 2], ['stalled', 2], ['no-pending', 2]])
    assert.deepEqual(migrations, ['source'])
  } finally {
    for (const handle of handles.reverse()) await handle.dispose()
    for (const mount of mounts.reverse()) await mount.dispose()
  }
})

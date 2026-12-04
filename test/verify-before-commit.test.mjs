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
import { verifyBeforeCommit } from 'dsh-trajectory-optimization'

const deploy = ['deploy', { env: 'prod', version: 'v2' }]
const toolResults = (messages) => messages.filter(({ role }) => role === 'tool')
const toolText = (messages) => toolResults(messages).flatMap(({ content }) => content).map(({ text }) => text).join('\n')

async function replay({ rules, steps, executePreview }) {
  const executed = []
  const requests = []
  const ctx = new Context()
  const mounts = []
  let handle

  class Replay extends LlmAdapter {
    async *stream({ messages }) {
      const step = requests.push(messages)
      const plan = steps[step - 1]
      assert.ok(plan, `Unexpected model step ${step}`)
      const calls = typeof plan === 'function' ? plan(messages) : plan
      for (const [index, [name, args]] of calls.entries()) {
        const block = { type: 'tool-call', id: `step-${step}-call-${index}`, name, arguments: JSON.stringify(args) }
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
      }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    }
  }

  function register(name, execute) {
    ctx.tools.register({
      name,
      description: name,
      parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, execution) {
        executed.push([name, args])
        return execute(args, execution)
      },
    })
  }

  try {
    for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop,
      verifyBeforeCommit({ rules })]) {
      const fiber = ctx.plugin(plugin)
      mounts.push(fiber)
      await fiber
    }
    ctx.llm.registerAdapter(['replay'], new Replay())
    if (executePreview) register('dry_run_deploy', executePreview)
    for (const { commitTool } of rules) {
      register(commitTool, (_args, execution) => {
        execution.concludeTurn()
        return { committed: true }
      })
    }
    handle = await ctx.agents.create({
      sessionId: 'generic-verify',
      agentOptions: { provider: 'replay', model: 'scripted-model' },
    })
    handle.agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Deploy v2 to prod' }],
    }))
    await handle.agent.whenIdle()
    const log = handle.agent.session.snapshotEvents()
    assert.deepEqual(log.filter(({ type }) => type === 'turn/end').map(({ data }) => data.reason.kind), ['completed'])
    return { executed, requests }
  } finally {
    await handle?.dispose()
    for (const mount of mounts.reverse()) await mount.dispose()
  }
}

test('verifyBeforeCommit works generically without domain-specific state callbacks', async () => {
  const { executed } = await replay({
    rules: [{
      commitTool: 'deploy',
      previewTool: 'dry_run_deploy',
      mapArgs: ({ env, version }) => ({ env, version }),
    }],
    steps: [[deploy], (messages) => [['deploy', { env: toolText(messages).includes('"safe":true') ? 'prod' : 'staging', version: 'v2' }]]],
    executePreview: () => ({ safe: false, reason: 'DB_MIGRATION_PENDING' }),
  })
  assert.deepEqual(executed, [
    ['dry_run_deploy', deploy[1]],
    ['deploy', { env: 'staging', version: 'v2' }],
  ])
})

test('require-preview blocks until a matching earlier tool call, with no automatic invocation', async () => {
  const lint = ['dry_run_deploy', { suite: 'lint' }]
  const unit = ['dry_run_deploy', { suite: 'unit' }]
  const rules = [{ mode: 'require-preview', commitTool: 'deploy', previewTool: 'dry_run_deploy', previewArgs: unit[1] }]
  assert.throws(() => verifyBeforeCommit({ rules: [{ ...rules[0], mode: 'required-preview' }] }), TypeError)
  const { executed, requests } = await replay({
    rules,
    executePreview: () => ({ passed: true }),
    steps: [[deploy], [lint], [deploy], [unit, deploy], [deploy]],
  })
  assert.deepEqual(executed, [lint, unit, deploy])
  assert.equal(requests.length, 5)
  assert.match(toolText(requests[1]), /Run dry_run_deploy yourself/)
  assert.match(toolText(requests[3]), /dry_run_deploy args {"suite":"unit"}/)
  const sameStep = toolResults(requests[4]).find(({ toolCallId }) => toolCallId === 'step-4-call-1')
  assert.equal(sameStep.isError, true)
  assert.match(sameStep.content[0].text, /current step before committing/)

  const unavailable = await replay({ rules, steps: [[deploy], []] })
  assert.deepEqual(unavailable.executed, [])
  assert.match(toolText(unavailable.requests[1]), /required verification tool dry_run_deploy is unavailable/)
})

test('a failed automatic call leaves the intervention available on the next model step', async () => {
  let attempts = 0
  const { executed, requests } = await replay({
    rules: [{ commitTool: 'deploy', previewTool: 'dry_run_deploy', maxInterventions: 1 }],
    steps: [[deploy, deploy], [deploy], [deploy]],
    executePreview: () => {
      if (++attempts === 1) throw new Error('Verification temporarily unavailable')
      return { passed: true }
    },
  })
  assert.deepEqual(executed, [['dry_run_deploy', deploy[1]], ['dry_run_deploy', deploy[1]], deploy])
  assert.match(toolText(requests[1]), /Verification temporarily unavailable/)
  assert.match(toolText(requests[2]), /"passed":true/)
})

test('a shared preview tool is evaluated independently for each rule', async () => {
  const shared = ['dry_run_deploy', { target: 'prod' }]
  const publish = ['publish', { revision: 'v2' }]
  const { executed, requests } = await replay({
    rules: [{
      mode: 'require-preview',
      commitTool: 'publish',
      previewTool: 'dry_run_deploy',
      previewArgs: { channel: 'prod' },
      normalizePreviewArgs: ({ target }) => ({ channel: target }),
      isPreviewRecorded: ({ value }) => value?.covers === 'publish',
    }, {
      mode: 'require-preview',
      commitTool: 'deploy',
      previewTool: 'dry_run_deploy',
      previewArgs: { env: 'prod' },
      normalizePreviewArgs: ({ target }) => ({ env: target }),
      isPreviewRecorded: ({ value }) => value?.covers === 'deploy',
    }],
    steps: [[shared], [publish], [deploy]],
    executePreview: () => ({ covers: 'deploy' }),
  })
  assert.deepEqual(executed, [shared, deploy])
  const earlierPublish = toolResults(requests[2]).find(({ toolCallId }) => toolCallId === 'step-2-call-0')
  assert.equal(earlierPublish.isError, true)
})

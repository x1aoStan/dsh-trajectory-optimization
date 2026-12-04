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

class ScriptedDeployAdapter extends LlmAdapter {
  steps = 0

  async *stream({ messages }) {
    this.steps += 1
    const toolText = messages.filter((m) => m.role === 'tool')
      .flatMap((m) => m.content).map((b) => b.text).join('\n')
    const call = this.steps === 1
      ? { id: 'c1', name: 'deploy', arguments: JSON.stringify({ env: 'prod', version: 'v2' }) }
      : {
          id: 'c2',
          name: 'deploy',
          arguments: JSON.stringify({ env: toolText.includes('"safe":true') ? 'prod' : 'staging', version: 'v2' }),
        }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', ...call } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

test('verifyBeforeCommit works generically without domain-specific state callbacks', async () => {
  const events = []
  const ctx = new Context()
  const mounts = []
  for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop]) {
    const f = ctx.plugin(plugin); mounts.push(f); await f
  }
  ctx.llm.registerAdapter(['replay'], new ScriptedDeployAdapter())
  ctx.tools.register({
    name: 'dry_run_deploy',
    description: 'Preview deployment diff',
    parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      events.push(['dry_run_deploy', args])
      return { safe: false, reason: 'DB_MIGRATION_PENDING' }
    },
  })
  ctx.tools.register({
    name: 'deploy',
    description: 'Execute deployment',
    parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, execution) => {
      events.push(['deploy', args])
      execution.concludeTurn()
      return { deployed: true }
    },
  })
  const vf = ctx.plugin(verifyBeforeCommit({
    rules: [{
      commitTool: 'deploy',
      previewTool: 'dry_run_deploy',
      mapArgs: (args) => ({ env: args.env, version: args.version }),
    }],
  }))
  mounts.push(vf); await vf

  const handle = await ctx.agents.create({
    sessionId: 'generic-verify',
    agentOptions: { provider: 'replay', model: 'scripted-model' },
  })
  try {
    handle.agent.followup(createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Deploy v2 to prod' }],
    }))
    await handle.agent.whenIdle()
    assert.deepEqual(events, [
      ['dry_run_deploy', { env: 'prod', version: 'v2' }],
      ['deploy', { env: 'staging', version: 'v2' }],
    ])
  } finally {
    await handle.dispose()
    for (const m of mounts.reverse()) await m.dispose()
  }
})

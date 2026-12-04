import assert from 'node:assert/strict'
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import agent from '@deepseek-ai/dsh-agent'
import agentLoop from '@deepseek-ai/dsh-agent-loop'
import compaction from '@deepseek-ai/dsh-compaction-basic'
import localFs from '@deepseek-ai/dsh-fs-local'
import llm, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import session from '@deepseek-ai/dsh-session'
import sessionProjection from '@deepseek-ai/dsh-session-projection'
import systemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as fsTools from '@deepseek-ai/dsh-tool-fs'
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native'
import tokenMeter from '@deepseek-ai/dsh-token-meter'
import tools from '@deepseek-ai/dsh-tools'
import workingDirectory from '@deepseek-ai/dsh-working-directory'
import { breakToolLoop, readBeforeEdit } from 'dsh-trajectory-optimization'

async function harness(t) {
  const ctx = new Context()
  const mounts = []
  let handle
  let script
  let step
  let prompt
  const sessionId = 'trajectory-guard-replay'

  async function mount(plugin, config) {
    const fiber = ctx.plugin(plugin, config)
    mounts.push(fiber)
    await fiber
  }
  t.after(async () => {
    await handle?.dispose()
    for (const fiber of mounts.reverse()) await fiber.dispose()
  })
  for (const plugin of [session, sessionProjection, systemPrompt, llm, agent, tools, nativeExecutor, agentLoop]) {
    await mount(plugin)
  }

  class Replay extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, context: { contextWindow: 16384 }, defaultMaxTokens: 256 }
    }

    async *stream({ messages, purpose }) {
      const calls = purpose === 'compaction' ? [] : await script[++step]?.()
      if (purpose !== 'compaction') {
        assert.ok(messages.some(({ id }) => id === prompt.id), 'Keep the original user request in context')
        assert.ok(calls, `Unexpected model step ${step + 1}`)
      }
      const blocks = calls.map(([name, args], index) => ({
        type: 'tool-call', id: `${prompt.id}-${step}-${index}`, name, arguments: JSON.stringify(args),
      }))
      if (!blocks.length) blocks.push({ type: 'text', text: 'Recorded the current outcome.' })
      for (const [index, block] of blocks.entries()) {
        yield { type: 'block-start', index, blockType: block.type }
        yield block.type === 'tool-call'
          ? { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
          : { type: 'text-delta', index, text: block.text }
        yield { type: 'block-end', index, block }
      }
      yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['replay'], new Replay())

  async function run(steps, text = 'Continue the current task.') {
    if (!handle) handle = await ctx.agents.create({
      sessionId, agentOptions: { provider: 'replay', model: 'scripted-model' },
    })
    const subject = handle.agent
    script = steps.map((calls) => typeof calls === 'function' ? calls : () => calls)
    step = -1
    prompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const before = subject.session.snapshotEvents().length
    subject.followup(prompt)
    await subject.whenIdle()
    const events = subject.session.snapshotEvents().slice(before)
    assert.equal(events.filter(({ type }) => type === 'turn/start').length, 1)
    return {
      subject,
      reason: events.findLast(({ type }) => type === 'turn/end').data.reason,
      results: events.filter(({ type }) => type === 'tool/result').map(({ data }) => data),
    }
  }

  function register(name, execute) {
    ctx.tools.register({
      name, description: name, parameters: { type: 'object' },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute,
    })
  }

  return { ctx, mount, run, register }
}

const resultText = ({ message }) => message.content.map(({ text }) => text).join('\n')

test('breakToolLoop stops equivalent failing and unchanged calls while allowing a different strategy', async (t) => {
  const { mount, register, run } = await harness(t)
  const searched = []
  const checked = []
  register('search', async (args) => {
    searched.push(args.query)
    if (args.query === 'broad') throw new Error('Search expression is unsupported')
    return { matches: 1 }
  })
  register('check', async ({ command }) => {
    checked.push(command)
    return { tests: checked.length === 1 ? 11 : 12, passed: true }
  })
  await mount(breakToolLoop({ rules: {
    search: {},
    check: { unchangedLimit: 2, groupArgs: () => ({ suite: 'unit' }) },
  } }))

  const broad = ['search', { query: 'broad', options: { first: true, second: false } }]
  const reordered = ['search', { options: { second: false, first: true }, query: 'broad' }]
  const result = await run([
    [broad], [reordered], [broad], [reordered], [['search', { query: 'specific' }]],
    [['check', { command: 'unit' }]], [['check', { command: 'unit --summary' }]],
    [['check', { command: 'unit --brief' }]], [['check', { command: 'unit --quiet' }]], [],
  ])
  assert.equal(result.reason.kind, 'completed')
  assert.deepEqual(searched, ['broad', 'broad', 'broad', 'specific'])
  assert.deepEqual(checked, ['unit', 'unit --summary', 'unit --brief'])
  for (const [index, expected] of [[3, /same error 3 times/], [8, /same result 2 times/]]) {
    assert.equal(result.results[index].error.code, 'TOOL_LOOP_BLOCKED')
    assert.match(resultText(result.results[index]), expected)
  }
})

test('breakToolLoop counts consecutive denied steps, resets on progress, keeps count on pending polling, and falls back when groupArgs fails', async (t) => {
  assert.throws(() => breakToolLoop({ rules: { wait: { groupArgs: 'bad' } } }), TypeError)
  assert.throws(() => breakToolLoop({ rules: { wait: null } }), TypeError)

  const { mount, register, run } = await harness(t)
  const waited = []
  const checked = []
  let checkVersion = 0
  register('wait', async ({ job }) => {
    waited.push(job)
    return { pending: true }
  })
  register('check', async ({ target }) => {
    checked.push(target)
    return { version: ++checkVersion }
  })
  await mount(breakToolLoop({
    rules: {
      wait: { maxCalls: 2 },
      check: {
        unchangedLimit: 2,
        groupArgs: ({ target }) => {
          if (target === 'throw') throw new Error('bad groupArgs')
          if (target === 'bigint') return { id: 1n }
          return { target }
        },
      },
    },
    maxDenials: 2,
  }))

  const wait = (job) => ['wait', { job }]
  // Step 1: wait(1) succeeds (calls=1)
  // Step 2: wait(2) succeeds (calls=2)
  // Step 3: 3 concurrent over-limit wait calls -> all 3 denied, counts as 1 consecutive denied step!
  // Step 4: check('throw') -> groupArgs throws, falls back to raw args and succeeds -> confirmed progress resets deniedSteps to 0!
  // Step 5: check('bigint') -> groupArgs returns BigInt, falls back to raw args and succeeds
  // Step 6: wait(6) denied (deniedSteps = 1)
  // Step 7: wait(7) denied (deniedSteps = 2 -> stops before next step)
  const stopped = await run([
    [wait(1)],
    [wait(2)],
    [wait(3), wait(4), wait(5)],
    [['check', { target: 'throw' }]],
    [['check', { target: 'bigint' }]],
    [wait(6)],
    [wait(7)],
  ])
  assert.deepEqual(waited, [1, 2])
  assert.deepEqual(checked, ['throw', 'bigint'])
  assert.equal(stopped.reason.kind, 'error')
  assert.match(stopped.reason.error.message, /after 2 consecutive denied steps/)
  assert.deepEqual(stopped.results.slice(2, 5).map(({ error }) => error.code), [
    'TOOL_LOOP_BLOCKED', 'TOOL_LOOP_BLOCKED', 'TOOL_LOOP_BLOCKED',
  ])

  // New turn resets limits and denial count; also verify polling returning pending preserves deniedSteps
  const nextTurn = await run([
    [wait(8)],
    [wait(9)],
    [wait(10)],
    [],
  ])
  assert.equal(nextTurn.reason.kind, 'completed')
  assert.deepEqual(waited, [1, 2, 8, 9])
})

test('breakToolLoop preserves consecutive denied steps when polling continues returning pending', async (t) => {
  const { mount, register, run } = await harness(t)
  const waited = []
  register('wait', async ({ job }) => {
    waited.push(job)
    return { pending: true }
  })
  register('bad', async () => {
    throw new Error('deterministic failure')
  })
  await mount(breakToolLoop({
    rules: {
      bad: { failureLimit: 1 },
      wait: { maxCalls: 4 },
    },
    maxDenials: 2,
  }))

  // Step 1: wait(1) -> { pending: true } (establishes polling baseline)
  // Step 2: bad() fails once
  // Step 3: bad() denied (deniedSteps = 1)
  // Step 4: wait(2) -> still { pending: true } (must NOT reset deniedSteps)
  // Step 5: bad() denied again (deniedSteps = 2 -> stops before step 6)
  const stopped = await run([
    [['wait', { job: 1 }]],
    [['bad', {}]],
    [['bad', {}]],
    [['wait', { job: 2 }]],
    [['bad', {}]],
  ])
  assert.deepEqual(waited, [1, 2])
  assert.equal(stopped.reason.kind, 'error')
  assert.match(stopped.reason.error.message, /after 2 consecutive denied steps/)
})

test('readBeforeEdit requires an earlier read, rejects stale writes, clears absent reads safely, delegates non-agent calls, and expires after compaction', async (t) => {
  assert.throws(() => readBeforeEdit({ readTools: [] }), TypeError)

  const { ctx, mount, run } = await harness(t)
  const directory = await mkdtemp(join(tmpdir(), 'trajectory-read-before-edit-'))
  const file = join(directory, 'settings.txt')
  const created = join(directory, 'new.txt')
  const vanished = join(directory, 'vanished.txt')
  t.after(async () => {
    for (const path of [file, created, vanished]) {
      await unlink(path).catch((error) => { if (error.code !== 'ENOENT') throw error })
    }
    await rmdir(directory)
  })
  await writeFile(file, 'original\n')
  await writeFile(vanished, 'temp\n')
  await mount(localFs, { cwd: directory })
  await mount(workingDirectory, { defaultDirectory: directory })
  await mount(fsTools, { readImage: false })
  // Host fallback policy to verify non-agent fs/*-intent delegates via next()
  ctx.on('fs/write-intent', (_target, _actor, _next) => ({ kind: 'overwrite' }))
  await mount(readBeforeEdit({ readTools: ['read', 'inspect'] }))
  await mount(tokenMeter)
  await mount(compaction, { auto: false, retainTokens: 32, headroomTokens: 512, maxTokens: 128 })

  // Non-agent fs/write-intent must delegate to host via next()
  const hostTarget = await ctx.fs.resolve('./settings.txt', { cwd: directory })
  const hostIntent = await ctx.waterfall('fs/write-intent', hostTarget, undefined, () => undefined)
  assert.deepEqual(hostIntent, { kind: 'overwrite' })

  const read = (path = './settings.txt') => ['read', { file_path: path }]
  const write = (path, content) => ['write', { file_path: path, content }]
  const edit = (from, to, path = file) => ['edit', { file_path: path, old_string: from, new_string: to }]
  const result = await run([
    [edit('original', 'lost')],
    [read(), edit('original', 'premature')],
    async () => {
      await writeFile(file, 'external change\n')
      return [write(file, 'stale overwrite'), edit('external change', 'stale edit')]
    },
    [read()], [edit('external change', 'after read')], [write(file, 'second stale overwrite')],
    [write(created, 'new file')], [write(created, 'unread overwrite')], [read()],
    // Read vanished.txt, delete it externally, read again (emits absent + FS_NOT_FOUND), then write should createIfAbsent
    [read(vanished)],
    async () => {
      await unlink(vanished)
      return [read(vanished)]
    },
    [write(vanished, 'recreated')],
    [],
  ], 'Check the file before editing. ' + 'Retain earlier implementation context. '.repeat(350))
  assert.equal(result.reason.kind, 'completed')
  assert.deepEqual(result.results.map(({ message }) => message.isError === true), [
    true, false, true, true, true, false, false, true, false, true, false,
    false, true, false,
  ])
  assert.match(resultText(result.results[0]), /Read the current version of .* with read or inspect in a separate step before modifying it/)
  assert.equal(result.results[3].error.code, 'FS_STALE_VERSION')
  assert.equal(result.results[4].error.code, 'FS_STALE_VERSION')
  assert.equal(result.results[9].error.code, 'FS_NOT_OBSERVED')
  assert.equal(result.results[12].error.code, 'FS_NOT_FOUND')
  assert.equal(await readFile(file, 'utf8'), 'after read\n')
  assert.equal(await readFile(created, 'utf8'), 'new file')
  assert.equal(await readFile(vanished, 'utf8'), 'recreated')

  const checkpoint = await ctx.compaction.compactNow(result.subject, new AbortController().signal)
  assert.ok(checkpoint, 'DSH must commit a compaction before testing invalidation')
  const after = await run([[edit('after read', 'skipped read')], [read()], [edit('after read', 'after compaction')], []])
  assert.equal(after.reason.kind, 'completed')
  assert.deepEqual(after.results.map(({ message }) => message.isError === true), [true, false, false])
  assert.equal(await readFile(file, 'utf8'), 'after compaction\n')
})

test('readBeforeEdit ignores a late absent result after a newer present read', async (t) => {
  const { ctx, mount, run } = await harness(t)
  const directory = await mkdtemp(join(tmpdir(), 'trajectory-read-late-absent-'))
  const file = join(directory, 'race.txt')
  t.after(async () => {
    await unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error })
    await rmdir(directory)
  })
  await writeFile(file, 'v1\n')
  await mount(localFs, { cwd: directory })
  await mount(workingDirectory, { defaultDirectory: directory })
  await mount(fsTools, { readImage: false })
  await mount(readBeforeEdit({ readTools: ['read', 'slow_read'] }))

  let releaseLateRead
  const lateReadPaused = new Promise((resolve) => { releaseLateRead = resolve })
  ctx.on('fs/observed', (_target, obs, actor) => {
    if (actor?.name === 'read' && obs.kind === 'present') releaseLateRead()
  })
  ctx.tools.register({
    name: 'slow_read',
    isConcurrencySafe: () => true,
    description: 'Emits absent before a concurrent read succeeds, then settles later',
    parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_args, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(_args, exec) {
      const target = await ctx.fs.resolve(file, { cwd: directory })
      ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
      await lateReadPaused
      throw new Error('FS_NOT_FOUND')
    },
  })

  const result = await run([
    [['slow_read', {}], ['read', { file_path: file }]],
    [['edit', { file_path: file, old_string: 'v1', new_string: 'v2' }]],
    [],
  ])
  assert.equal(result.reason.kind, 'completed')
  assert.deepEqual(result.results.map(({ message }) => message.isError === true), [true, false, false])
  assert.equal(await readFile(file, 'utf8'), 'v2\n')
})

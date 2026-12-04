function resolveReadTools({ readTool = 'read', readTools } = {}) {
  const list = readTools === undefined ? [readTool] : readTools
  if (!Array.isArray(list) || list.length === 0 || !list.every((name) => typeof name === 'string' && name.trim())) {
    throw new TypeError('readTools must be a non-empty array of non-empty tool names')
  }
  return [...new Set(list)]
}

/** Use the DSH filesystem provider's version guards for tools that emit fs/* intents. */
export function readBeforeEdit(options = {}) {
  const allowedTools = resolveReadTools(options)
  const readToolSet = new Set(allowedTools)
  const readToolLabel = allowedTools.join(' or ')

  return {
    name: 'trajectory-read-before-edit',
    inject: ['agents', 'fs', 'sessions', 'tools'],
    apply(ctx) {
      const observations = new WeakMap()
      const pending = new WeakMap()
      let observationSeq = 0

      ctx.on('session/event', (session, event) => {
        if (event.type === 'compaction/end' && event.data.error === undefined) observations.delete(session)
      })

      ctx.on('tools/pre-execute', (exec, next) => {
        if (!readToolSet.has(exec.name) || !exec.agent) return next()
        const session = exec.agent.session
        const { openTurnStartSeq, lastStepStartSeq: step } = ctx.agents.turnBoundaryOf(session)
        if (openTurnStartSeq === null || step === null) return next()
        let files = observations.get(session)
        if (!files) {
          files = new Map()
          observations.set(session, files)
        }
        pending.set(exec.token, { session, files, step, observed: new Map() })
        return next()
      })

      ctx.on('fs/observed', (target, observation, actor) => {
        const read = pending.get(actor?.token)
        if (!read) return
        if (observation.kind === 'present') {
          read.observed.set(target.targetKey, { kind: 'present', version: observation.version, seq: ++observationSeq })
        } else if (observation.kind === 'absent') {
          read.observed.set(target.targetKey, { kind: 'absent', seq: ++observationSeq })
        }
      })

      ctx.on('tools/result', (exec, result) => {
        const read = pending.get(exec.token)
        if (!read) return
        pending.delete(exec.token)
        if (observations.get(read.session) !== read.files) return
        for (const [path, entry] of read.observed) {
          const existing = read.files.get(path)
          if (existing && existing.seq >= entry.seq) continue
          if (entry.kind === 'absent') {
            read.files.set(path, { kind: 'absent', seq: entry.seq })
          } else if (!result.isError) {
            read.files.set(path, { kind: 'present', step: read.step, version: entry.version, seq: entry.seq })
          }
        }
      })

      function priorRead(target, session) {
        const read = observations.get(session)?.get(target.targetKey)
        if (read?.kind !== 'present') return undefined
        return read.step === ctx.agents.turnBoundaryOf(session).lastStepStartSeq ? undefined : read
      }

      ctx.on('fs/write-intent', async (target, actor, next) => {
        const session = actor?.agent?.session
        if (!session) return next()
        const read = priorRead(target, session)
        return read ? { kind: 'replaceIfVersion', version: read.version } : { kind: 'createIfAbsent' }
      }, { prepend: true })

      async function requireRead(target, actor, next) {
        const session = actor?.agent?.session
        if (!session) return next()
        const read = priorRead(target, session)
        if (!read) {
          throw new Error(
            `Read the current version of ${JSON.stringify(target.displayPath)} with ${readToolLabel} in a separate step before modifying it.`,
          )
        }
        return { version: read.version }
      }

      ctx.on('fs/edit-intent', requireRead, { prepend: true })
      ctx.on('fs/delete-intent', requireRead, { prepend: true })
    },
  }
}

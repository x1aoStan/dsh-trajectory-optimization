/** Use the DSH filesystem provider's version guards for tools that emit fs/* intents. */
export function readBeforeEdit({ readTool = 'read' } = {}) {
  return {
    name: 'trajectory-read-before-edit',
    inject: ['agents', 'fs', 'sessions', 'tools'],
    apply(ctx) {
      const observations = new WeakMap()
      const pending = new WeakMap()

      ctx.on('session/event', (session, event) => {
        if (event.type === 'compaction/end' && event.data.error === undefined) observations.delete(session)
      })

      ctx.on('tools/pre-execute', (exec, next) => {
        if (exec.name !== readTool || !exec.agent) return next()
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
        if (read && observation.kind === 'present') read.observed.set(target.targetKey, observation.version)
      })

      ctx.on('tools/result', (exec, result) => {
        const read = pending.get(exec.token)
        if (!read) return
        pending.delete(exec.token)
        if (result.isError || observations.get(read.session) !== read.files) return
        for (const [path, version] of read.observed) read.files.set(path, { step: read.step, version })
      })

      function priorRead(target, actor) {
        const session = actor?.agent?.session
        if (!session) return undefined
        const read = observations.get(session)?.get(target.targetKey)
        return read?.step === ctx.agents.turnBoundaryOf(session).lastStepStartSeq ? undefined : read
      }

      ctx.on('fs/write-intent', async (target, actor) => {
        const read = priorRead(target, actor)
        return read ? { kind: 'replaceIfVersion', version: read.version } : { kind: 'createIfAbsent' }
      })

      async function requireRead(target, actor) {
        const read = priorRead(target, actor)
        if (!read) throw new Error(`Read ${JSON.stringify(target.displayPath)} with ${readTool} in a separate step before modifying it.`)
        return { version: read.version }
      }

      ctx.on('fs/edit-intent', requireRead)
      ctx.on('fs/delete-intent', requireRead)
    },
  }
}

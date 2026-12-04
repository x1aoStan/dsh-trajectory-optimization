import { randomUUID } from 'node:crypto'

/**
 * readPendingWork(agent, { turn, signal }) returns verified { completed, pending }
 * descriptions for this turn, or undefined when no unfinished work is known.
 */
export function resumeAfterSilentStop(readPendingWork) {
  return {
    name: 'trajectory-resume-after-silent-stop',
    inject: ['agents', 'sessions'],
    apply(ctx) {
      const turns = new WeakMap()

      ctx.on('session/event', (session, event) => {
        if (event.type === 'turn/start') {
          turns.set(session, { turn: event.data.turn, toolSucceeded: false, silentStop: false, resumed: false })
          return
        }
        if (event.type === 'turn/end') {
          turns.delete(session)
          return
        }
        if (event.type !== 'assistant/message' && event.type !== 'tool/result') return
        const state = turns.get(session)
        if (!state || event.data.turn !== state.turn) return
        if (event.type === 'tool/result' && !event.data.message.isError) state.toolSucceeded = true
        if (event.type === 'assistant/message') {
          const { message, stream, interrupted } = event.data
          const finish = stream?.findLast((entry) => entry.chunk?.type === 'finish')?.chunk
          state.silentStop = !interrupted && finish?.reason.kind === 'stop'
            && message.content.some((block) => block.type === 'reasoning' && block.text?.trim())
            && message.content.every((block) => block.type === 'reasoning' || (block.type === 'text' && !block.text.trim()))
        }
      })

      ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
        const state = turns.get(agent.session)
        if (state?.turn !== turn || !state.toolSucceeded || !state.silentStop) return
        signal.throwIfAborted()
        const work = await readPendingWork(agent, { turn, signal })
        signal.throwIfAborted()
        if (agent.inbox.nextStep.length > 0 || !work?.completed?.trim() || !work.pending?.trim()) return

        const progress = `Completed: ${work.completed.trim()}\nPending: ${work.pending.trim()}`
        if (state.resumed) throw new Error(`The assistant stopped without a reply again after one recovery attempt.\n${progress}`)

        state.resumed = true
        agent.steer({
          id: randomUUID(),
          role: 'user',
          source: { kind: 'trajectory-silent-stop', form: 'notice', summary: 'Resuming unfinished work after an empty response.' },
          content: [{
            type: 'text',
            text: `${progress}\nContinue from the verified state without repeating completed work. Take the next authorized action, or give a concrete blocker if you cannot proceed.`,
          }],
        })
      })
    },
  }
}

import { z } from 'zod'

const sectionName = 'trajectory:workspace-after-compaction'

/**
 * readSources(agent) synchronously reads the canonical files applicable to that
 * agent's current task and returns their { path, content } pairs. An empty list
 * leaves the model's context alone.
 */
export function reloadAfterCompaction(readSources) {
  return {
    name: 'trajectory-reload-after-compaction',
    inject: ['sessionProjections', 'systemPrompt'],
    async apply(ctx) {
      const checkpoints = await ctx.sessionProjections.register({
        key: 'trajectoryLastSuccessfulCompaction',
        stateVersion: 1,
        stateSchema: z.number().int().nonnegative().nullable(),
        init: () => null,
        apply: (previous, event) => event.type === 'compaction/end' && event.data.error === undefined
          ? event.seq
          : previous,
      })
      const reloaded = new WeakMap()

      ctx.systemPrompt.context({
        name: sectionName,
        order: 900,
        interpolate: false,
        required: true,
        text({ agent, signal }) {
          if (!agent) return ''
          const session = agent.session
          const checkpoint = checkpoints.stateOf(session)
          if (checkpoint === null) return ''

          const saved = reloaded.get(session)
          if (saved?.checkpoint === checkpoint) return saved.text

          signal?.throwIfAborted()
          const sources = readSources(agent)
          signal?.throwIfAborted()
          const text = sources.length === 0 ? '' : [
            `Workspace sources reread after compaction (event ${checkpoint}).`,
            'Check the next action against these sources before proceeding. Reuse any existing solution they identify.',
            ...sources.map(({ path, content }) => `--- ${path} ---\n${content}`),
          ].join('\n\n')
          reloaded.set(session, { checkpoint, text })
          return text
        },
      })
    },
  }
}

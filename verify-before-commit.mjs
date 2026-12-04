import { isDeepStrictEqual } from 'node:util'

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function pause(reason, code = 'VERIFY_BEFORE_COMMIT') {
  return {
    kind: 'deny',
    reason,
    info: { name: 'TrajectoryVerify', code },
  }
}

const DEFAULT_MESSAGES = {
  waitSameStep: 'Action paused. Read the verification result from the current step before committing.',
  stateChanged: 'Action paused because state changed during verification. Inspect the latest state before retrying.',
  pauseWithEvidence: (previewTool, args, evidence) => [
    `Action paused. Review the ${previewTool} result before deciding whether to retry or abort.`,
    `${previewTool} args ${JSON.stringify(args)}`,
    `${previewTool} result ${JSON.stringify(evidence)}`,
  ].join('\n'),
}

/**
 * Generic DSH trajectory-optimization plugin that intercepts commit/mutation tools
 * when no matching verification/preview tool call has been observed in an earlier
 * model step for the same decision state.
 */
export function verifyBeforeCommit(options) {
  const {
    name = 'trajectory-verify-before-commit',
    readState,
    rules = [],
    code = 'VERIFY_BEFORE_COMMIT',
  } = options

  const byCommitTool = new Map(rules.map((rule) => [rule.commitTool, rule]))
  const byPreviewTool = new Map()
  for (const rule of rules) {
    const list = byPreviewTool.get(rule.previewTool) ?? []
    list.push(rule)
    byPreviewTool.set(rule.previewTool, list)
  }

  return {
    name,
    inject: ['agents', 'tools'],
    apply(ctx) {
      const decisions = new WeakMap()
      const pendingPreviews = new WeakMap()

      function activeDecision(agent) {
        if (!agent) return undefined
        const boundary = ctx.agents.turnBoundaryOf(agent.session)
        if (boundary.openTurnStartSeq === null || boundary.lastStepStartSeq === null) return undefined
        const decision = readState
          ? readState(agent)
          : { id: `turn-${boundary.openTurnStartSeq}` }
        if (typeof decision?.id !== 'string' || !decision.id) return undefined

        const key = decision.id
        const step = boundary.lastStepStartSeq
        let state = decisions.get(agent)
        if (state?.key !== key) {
          state = { key, previews: [], interventions: 0, interventionStep: null }
          decisions.set(agent, state)
        }
        return { decision, state, step }
      }

      ctx.on('tools/result', (exec, result) => {
        const pending = pendingPreviews.get(exec.token)
        if (!pending) return
        const recorded = pending.rule.isPreviewRecorded
          ? pending.rule.isPreviewRecorded(result)
          : !result.isError
        if (!recorded) return
        const current = readState ? readState(exec.agent) : { id: pending.state.key }
        if (current?.id === pending.state.key) {
          pending.state.previews.push({
            tool: exec.name,
            args: pending.args,
            step: pending.step,
            value: result.value,
          })
        }
      })

      ctx.on('tools/pre-execute', async (exec, next) => {
        const previewRules = byPreviewTool.get(exec.name)
        const commitRule = byCommitTool.get(exec.name)
        if (!previewRules && !commitRule) return next()

        const active = activeDecision(exec.agent)
        if (!active) return next()
        const { decision, state, step } = active
        const input = exec.arguments
        if (!isPlainObject(input)) return next()

        if (previewRules) {
          const rule = previewRules[0]
          const args = rule.normalizePreviewArgs ? rule.normalizePreviewArgs(input) : input
          pendingPreviews.set(exec.token, { rule, args, state, step })
          if (!commitRule) return next()
        }

        if (!commitRule) return next()

        const messages = { ...DEFAULT_MESSAGES, ...commitRule.messages }
        if (state.interventionStep === step) {
          return pause(messages.waitSameStep, code)
        }

        const previewArgs = commitRule.mapArgs(input, {
          state: decision,
          previews: state.previews,
          agent: exec.agent,
          toolSet: exec.toolSet,
        })
        if (!isPlainObject(previewArgs)) return next()

        const matches = (preview) => preview.tool === commitRule.previewTool && (
          commitRule.matchPreview
            ? commitRule.matchPreview(previewArgs, preview, input)
            : isDeepStrictEqual(preview.args, previewArgs)
        )
        const matching = state.previews.filter(matches)
        if (matching.some((preview) => preview.step !== step)) return next()
        if (matching.length) return pause(messages.waitSameStep, code)

        const maxInterventions = commitRule.maxInterventions ?? 1
        const quotaOk = decision.quotaRemaining === undefined || decision.quotaRemaining > 0
        if (state.interventions >= maxInterventions || !quotaOk) return next()
        if (!ctx.tools.executable(commitRule.previewTool, exec.agent, exec.toolSet)) return next()

        state.interventions += 1
        state.interventionStep = step
        const { results } = await ctx.tools.execute({
          agent: exec.agent,
          signal: exec.signal,
          toolSet: exec.toolSet,
          calls: [{
            type: 'tool-call',
            id: `${exec.callId}-preview`,
            name: commitRule.previewTool,
            arguments: JSON.stringify(previewArgs),
          }],
        })
        const result = results[0].result
        const after = readState ? readState(exec.agent) : { id: state.key }
        if (after?.id !== state.key) {
          return pause(messages.stateChanged, code)
        }

        const evidence = result.isError ? result.error.message : result.value
        return pause(messages.pauseWithEvidence(commitRule.previewTool, previewArgs, evidence), code)
      })
    },
  }
}

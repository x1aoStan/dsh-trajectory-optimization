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
  invalidPreviewArgs: 'Action paused because the required verification arguments could not be determined.',
  previewUnavailable: (previewTool) => `Action paused. The required verification tool ${previewTool} is unavailable. Report this blocker.`,
  previewRequired: (previewTool, args) => [
    `Action paused. Run ${previewTool} yourself and read its result in a separate step before retrying.`,
    `${previewTool} args ${JSON.stringify(args)}`,
  ].join('\n'),
  pauseWithEvidence: (previewTool, args, evidence) => [
    `Action paused. Review the ${previewTool} result before deciding whether to retry or abort.`,
    `${previewTool} args ${JSON.stringify(args)}`,
    `${previewTool} result ${JSON.stringify(evidence)}`,
  ].join('\n'),
}

/**
 * Generic DSH trajectory-optimization plugin that intercepts commit/mutation tools
 * when no matching verification/preview tool call has been observed in an earlier
 * model step for the same decision state. A rule with mode 'require-preview'
 * asks the model to perform that verification without invoking the tool itself.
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
    if (rule.mode !== undefined && rule.mode !== 'auto' && rule.mode !== 'require-preview') {
      throw new TypeError(`Unknown verification mode for ${rule.commitTool}: ${rule.mode}`)
    }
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
          state = {
            key,
            previews: new Map(rules.map((rule) => [rule, []])),
            interventions: 0,
            interventionStep: null,
          }
          decisions.set(agent, state)
        }
        return { decision, state, step }
      }

      ctx.on('tools/result', (exec, result) => {
        const pending = pendingPreviews.get(exec.token)
        if (!pending) return
        const current = readState ? readState(exec.agent) : { id: pending.state.key }
        if (current?.id !== pending.state.key) return

        for (const { rule, args } of pending.entries) {
          const recorded = rule.isPreviewRecorded ? rule.isPreviewRecorded(result) : !result.isError
          if (!recorded) continue
          pending.state.previews.get(rule).push({
            tool: exec.name,
            args,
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

        if (previewRules && isPlainObject(input)) {
          const entries = previewRules.map((rule) => ({
            rule,
            args: rule.normalizePreviewArgs ? rule.normalizePreviewArgs(input) : input,
          }))
          pendingPreviews.set(exec.token, { entries, state, step })
        }

        if (!commitRule) return next()

        const messages = { ...DEFAULT_MESSAGES, ...commitRule.messages }
        const manual = commitRule.mode === 'require-preview'
        if (!isPlainObject(input)) return manual ? pause(messages.invalidPreviewArgs, code) : next()
        if (state.interventionStep === step) {
          return pause(messages.waitSameStep, code)
        }

        const previews = state.previews.get(commitRule)
        const previewArgs = commitRule.mapArgs
          ? commitRule.mapArgs(input, { state: decision, previews, agent: exec.agent, toolSet: exec.toolSet })
          : commitRule.previewArgs ?? input
        if (!isPlainObject(previewArgs)) return manual ? pause(messages.invalidPreviewArgs, code) : next()

        const matching = previews.filter((preview) => commitRule.matchPreview
          ? commitRule.matchPreview(previewArgs, preview, input)
          : isDeepStrictEqual(preview.args, previewArgs))
        if (matching.some((preview) => preview.step !== step)) return next()
        if (matching.length) return pause(messages.waitSameStep, code)

        if (manual) {
          if (!ctx.tools.executable(commitRule.previewTool, exec.agent, exec.toolSet)) {
            return pause(messages.previewUnavailable(commitRule.previewTool), code)
          }
          return pause(messages.previewRequired(commitRule.previewTool, previewArgs), code)
        }

        const maxInterventions = commitRule.maxInterventions ?? 1
        const quotaOk = decision.quotaRemaining === undefined || decision.quotaRemaining > 0
        if (state.interventions >= maxInterventions || !quotaOk) return next()
        if (!ctx.tools.executable(commitRule.previewTool, exec.agent, exec.toolSet)) return next()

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
        if (!result.isError) state.interventions += 1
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

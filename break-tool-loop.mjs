import { createHash } from 'node:crypto'

function fingerprint(value) {
  const json = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    : item)
  return createHash('sha256').update(json ?? 'undefined').digest('hex')
}

function requireLimit(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`)
}

/** Guard only the configured tools. Limits and repeated outcomes reset on each turn. */
export function breakToolLoop({ rules = {}, maxDenials = 3 } = {}) {
  requireLimit(maxDenials, 'maxDenials')
  const guarded = new Map(Object.entries(rules).map(([tool, rule]) => {
    const { failureLimit = 3, unchangedLimit, maxCalls, groupArgs } = rule
    requireLimit(failureLimit, `${tool}.failureLimit`)
    if (unchangedLimit !== undefined) requireLimit(unchangedLimit, `${tool}.unchangedLimit`)
    if (maxCalls !== undefined) requireLimit(maxCalls, `${tool}.maxCalls`)
    return [tool, { failureLimit, unchangedLimit, maxCalls, groupArgs }]
  }))

  return {
    name: 'trajectory-break-tool-loop',
    inject: ['agents', 'tools'],
    apply(ctx) {
      const turns = new WeakMap()
      const pending = new WeakMap()

      ctx.on('tools/pre-execute', async (exec, next) => {
        const rule = guarded.get(exec.name)
        if (!rule || !exec.agent) return next()
        const decision = await next()
        if (decision.kind !== 'allow' && decision.kind !== 'ask') return decision
        exec.signal.throwIfAborted()
        const { openTurnStartSeq: turn } = ctx.agents.turnBoundaryOf(exec.agent.session)
        if (turn === null) return decision

        let state = turns.get(exec.agent)
        if (state?.turn !== turn) {
          state = { turn, calls: new Map(), outcomes: new Map(), denials: 0, lastDenial: '' }
          turns.set(exec.agent, state)
        }
        const args = rule.groupArgs ? rule.groupArgs(exec.arguments, exec.agent) : exec.arguments
        const key = `${exec.name}:${fingerprint(args)}`
        const calls = state.calls.get(exec.name) ?? 0
        const outcome = state.outcomes.get(key)
        let reason
        if (calls >= (rule.maxCalls ?? Infinity)) {
          reason = `The per-turn limit of ${rule.maxCalls} calls to ${exec.name} was reached. Summarize the current status or use another way to proceed.`
        } else if (outcome?.failed && outcome.count >= rule.failureLimit) {
          reason = `${exec.name} returned the same error ${outcome.count} times for equivalent arguments. Change the inputs or use a different approach.`
        } else if (outcome && !outcome.failed && outcome.count >= (rule.unchangedLimit ?? Infinity)) {
          reason = `${exec.name} returned the same result ${outcome.count} times for equivalent arguments. Use the existing result or inspect something that could change the conclusion.`
        }
        if (reason) {
          state.denials = Math.min(maxDenials, state.denials + 1)
          state.lastDenial = reason
          return { kind: 'deny', reason, info: { name: 'TrajectoryToolLoop', code: 'TOOL_LOOP_BLOCKED' } }
        }

        state.calls.set(exec.name, calls + 1)
        pending.set(exec.token, { key, state, rule, dispatched: false })
        return decision
      })

      ctx.on('tools/execute', (exec, next) => {
        const call = pending.get(exec.token)
        if (call) call.dispatched = true
        return next()
      })

      ctx.on('tools/result', (exec, result) => {
        const call = pending.get(exec.token)
        if (!call) return
        pending.delete(exec.token)
        const { key, state, rule } = call
        if (!call.dispatched) {
          state.calls.set(exec.name, state.calls.get(exec.name) - 1)
          return
        }
        if (exec.signal.aborted || result.error?.info?.name === 'AbortError') return
        if (!result.isError && rule.unchangedLimit === undefined) {
          state.outcomes.delete(key)
          return
        }
        const resultKey = fingerprint(result.isError ? [result.error.info?.code, result.error.message] : result.value)
        const previous = state.outcomes.get(key)
        const count = previous?.failed === result.isError && previous.resultKey === resultKey ? previous.count + 1 : 1
        state.outcomes.set(key, { resultKey, failed: result.isError, count })
      })

      ctx.on('agent/pre-step', ({ agent }, next) => {
        const state = turns.get(agent)
        const { openTurnStartSeq: turn } = ctx.agents.turnBoundaryOf(agent.session)
        if (state?.turn === turn && state.denials >= maxDenials) {
          throw new Error(`Stopped this turn after ${maxDenials} repeated tool denials. ${state.lastDenial}`)
        }
        return next()
      })
    },
  }
}

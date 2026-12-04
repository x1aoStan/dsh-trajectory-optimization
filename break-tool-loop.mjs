import { createHash } from 'node:crypto'

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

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
  if (!isPlainObject(rules)) throw new TypeError('rules must be a plain object')

  const guarded = new Map(Object.entries(rules).map(([tool, rule]) => {
    if (!isPlainObject(rule)) throw new TypeError(`Rule for ${tool} must be a plain object`)
    const { failureLimit = 3, unchangedLimit, maxCalls, groupArgs } = rule
    requireLimit(failureLimit, `${tool}.failureLimit`)
    if (unchangedLimit !== undefined) requireLimit(unchangedLimit, `${tool}.unchangedLimit`)
    if (maxCalls !== undefined) requireLimit(maxCalls, `${tool}.maxCalls`)
    if (groupArgs !== undefined && typeof groupArgs !== 'function') {
      throw new TypeError(`${tool}.groupArgs must be a function`)
    }
    return [tool, { failureLimit, unchangedLimit, maxCalls, groupArgs }]
  }))

  return {
    name: 'trajectory-break-tool-loop',
    inject: ['agents', 'sessions', 'tools'],
    apply(ctx) {
      const turns = new WeakMap()
      const pending = new WeakMap()

      function releaseReservation(call) {
        if (!call.state.reservations.delete(call.token)) return
        const current = call.state.calls.get(call.tool) ?? 0
        if (current > 1) call.state.calls.set(call.tool, current - 1)
        else call.state.calls.delete(call.tool)
      }

      function groupKey(tool, rule, exec) {
        if (!rule.groupArgs) return `${tool}:${fingerprint(exec.arguments)}`
        try {
          return `${tool}:${fingerprint(rule.groupArgs(exec.arguments, exec.agent))}`
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          ctx.logger?.warn(`breakToolLoop: ${tool}.groupArgs failed (${detail}); falling back to raw arguments`)
          return `${tool}:${fingerprint(exec.arguments)}`
        }
      }

      ctx.on('session/event', (session, event) => {
        if (event.type !== 'step/end' && event.type !== 'turn/end') return
        const state = turns.get(session)
        if (!state) return
        if (event.type === 'turn/end') {
          turns.delete(session)
          return
        }
        for (const call of [...state.reservations.values()]) {
          if (call.dispatched) continue
          if (call.step === event.data.step || event.data.step === undefined) {
            pending.delete(call.token)
            releaseReservation(call)
          }
        }
      })

      ctx.on('tools/pre-execute', async (exec, next) => {
        const rule = guarded.get(exec.name)
        if (!rule || !exec.agent) return next()
        const decision = await next()
        if (decision.kind !== 'allow' && decision.kind !== 'ask') return decision
        exec.signal.throwIfAborted()
        const session = exec.agent.session
        const { openTurnStartSeq: turn, lastStepStartSeq: step } = ctx.agents.turnBoundaryOf(session)
        if (turn === null) return decision

        let state = turns.get(session)
        if (state?.turn !== turn) {
          state = {
            turn,
            calls: new Map(),
            outcomes: new Map(),
            lastToolResult: new Map(),
            reservations: new Map(),
            deniedSteps: 0,
            lastDeniedStep: null,
            lastDenial: '',
          }
          turns.set(session, state)
        }
        const key = groupKey(exec.name, rule, exec)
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
          if (state.lastDeniedStep !== step) {
            state.deniedSteps = Math.min(maxDenials, state.deniedSteps + 1)
            state.lastDeniedStep = step
          }
          state.lastDenial = reason
          return { kind: 'deny', reason, info: { name: 'TrajectoryToolLoop', code: 'TOOL_LOOP_BLOCKED' } }
        }

        state.calls.set(exec.name, calls + 1)
        const call = { token: exec.token, tool: exec.name, step, key, state, rule, dispatched: false }
        state.reservations.set(exec.token, call)
        pending.set(exec.token, call)
        return decision
      })

      ctx.on('tools/execute', (exec, next) => {
        const call = pending.get(exec.token)
        if (call) {
          call.dispatched = true
          call.state.reservations.delete(exec.token)
        }
        return next()
      })

      ctx.on('tools/result', (exec, result) => {
        const call = pending.get(exec.token)
        if (!call) {
          if (!exec.agent || exec.signal.aborted || result.isError) return
          const state = turns.get(exec.agent.session)
          if (state) {
            state.deniedSteps = 0
            state.lastDeniedStep = null
          }
          return
        }
        pending.delete(exec.token)
        const { key, state, rule } = call
        if (!call.dispatched) {
          releaseReservation(call)
          return
        }
        if (exec.signal.aborted || result.error?.info?.name === 'AbortError') return

        const resultKey = fingerprint(result.isError ? [result.error.info?.code, result.error.message] : result.value)
        const previous = state.outcomes.get(key)
        const previousToolResult = state.lastToolResult.get(exec.name)

        if (!result.isError) {
          state.lastToolResult.set(exec.name, resultKey)
          const sameKeyOutcome = Boolean(previous && !previous.failed && previous.resultKey === resultKey)
          const samePollingOutcome = rule.maxCalls !== undefined && previousToolResult === resultKey
          if (!sameKeyOutcome && !samePollingOutcome) {
            state.deniedSteps = 0
            state.lastDeniedStep = null
          }
          if (rule.unchangedLimit === undefined) {
            state.outcomes.delete(key)
            return
          }
        }

        const count = previous?.failed === result.isError && previous.resultKey === resultKey ? previous.count + 1 : 1
        state.outcomes.set(key, { resultKey, failed: result.isError, count })
      })

      ctx.on('agent/pre-step', ({ agent }, next) => {
        const state = turns.get(agent.session)
        const { openTurnStartSeq: turn } = ctx.agents.turnBoundaryOf(agent.session)
        if (state?.turn === turn && state.deniedSteps >= maxDenials) {
          throw new Error(`Stopped this turn after ${maxDenials} consecutive denied steps. ${state.lastDenial}`)
        }
        return next()
      })
    },
  }
}

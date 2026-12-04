/**
 * Mount in the Agent scope once a named tool has an explicit confirmation
 * requirement. matchesArgs and describeScope receive that invocation's frozen
 * arguments. Without a predicate, every invocation of the named tool matches.
 */
export function confirmBeforeAction({ tool, matchesArgs = () => true, describeScope }) {
  return {
    name: 'trajectory-confirm-before-action',
    inject: ['tools'],
    apply(ctx) {
      ctx.on('tools/pre-execute', async (execution, next) => {
        if (execution.name !== tool) return next()

        const decision = await next()
        if (decision.kind !== 'allow') return decision

        const matches = matchesArgs(execution.arguments)
        if (matches === false) return decision
        if (matches !== true) {
          return { kind: 'deny', reason: `The approval predicate for ${tool} must return true or false.` }
        }

        const scope = describeScope(execution.arguments)
        if (typeof scope !== 'string' || !scope.trim()) {
          return { kind: 'deny', reason: `The requested scope for ${tool} could not be described for approval.` }
        }

        const reason = `Confirm this ${tool} operation. ${scope.trim()}`
        return { kind: 'ask', reason, displayReason: { en: reason } }
      }, { prepend: true })
    },
  }
}

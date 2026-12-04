/**
 * Mount in the Agent scope once a named tool has an explicit confirmation
 * requirement. describeScope receives that invocation's frozen arguments.
 */
export function confirmBeforeAction({ tool, describeScope }) {
  return {
    name: 'trajectory-confirm-before-action',
    inject: ['tools'],
    apply(ctx) {
      ctx.on('tools/pre-execute', async (execution, next) => {
        if (execution.name !== tool) return next()

        const decision = await next()
        if (decision.kind !== 'allow') return decision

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

import { verifyBeforeCommit } from '../verify-before-commit.mjs'

export { verifyBeforeCommit }

const previewTool = 'dry_run_admit'
const decisionTool = 'commit_schedule'

function previewArguments(args, vehicleField) {
  return {
    candidate_vehicle_ids: args[vehicleField] ?? [],
    lane_batches: args.lane_batches ?? [],
    vehicle_speed_profiles: args.vehicle_speed_profiles ?? [],
    pedestrian_phases: args.pedestrian_phases ?? [],
  }
}

function hasAdmissions(args) {
  return args.candidate_vehicle_ids.length > 0 || args.lane_batches.length > 0 || args.pedestrian_phases.length > 0
}

function candidateForWait(observation, sleepTicks, previews = []) {
  const candidates = observation.stoplineCandidates ?? []
  if (!candidates.length) return undefined

  const tested = new Set(previews.flatMap((p) => p.args.candidate_vehicle_ids ?? []))
  const incidentBlocked = new Set(Object.keys(observation.incidentBlocked ?? {}))
  const reserved = new Set(Object.keys(observation.reservedUntil ?? {}))

  const viable = candidates.filter(([id, , , , routeId]) => !tested.has(id) && !incidentBlocked.has(routeId))
  const pool = viable.length ? viable : candidates
  const unreserved = pool.filter(([, , , , routeId]) => !reserved.has(routeId))
  const preferred = unreserved.length ? unreserved : pool

  const preferredIds = new Set(preferred.map(([id]) => id))
  const urgent = observation.driverAlerts?.find(
    ([id, , , , patience]) => preferredIds.has(id) && patience <= sleepTicks,
  )
  return urgent?.[0] ?? preferred[0]?.[0]
}

/**
 * readDecision(agent) returns the current benchmark decision, the observation
 * supplied to that Agent, and the remaining dry-run quota. It returns undefined
 * when the Agent is outside a traffic decision.
 */
export function previewBeforeCommit(readDecision) {
  return verifyBeforeCommit({
    name: 'trajectory-preview-before-commit',
    code: 'PREVIEW_BEFORE_COMMIT',
    readState: (agent) => {
      const decision = readDecision(agent)
      if (!decision) return undefined
      return { ...decision, quotaRemaining: decision.dryRunsRemaining }
    },
    rules: [{
      commitTool: decisionTool,
      previewTool,
      normalizePreviewArgs: (input) => previewArguments(input, 'candidate_vehicle_ids'),
      isPreviewRecorded: (result) => (
        !result.isError
        && typeof result.value?.ok === 'boolean'
        && result.value.reason !== 'DRY_RUN_QUOTA_EXHAUSTED'
      ),
      mapArgs: (input, { state, previews }) => {
        const args = previewArguments(input, 'admit_vehicle_ids')
        if (!Object.values(args).every(Array.isArray)) return undefined
        if (!hasAdmissions(args)) {
          const candidate = candidateForWait(state.observation, input.sleep_ticks, previews)
          if (!candidate) return undefined
          args.candidate_vehicle_ids = [candidate]
        }
        return args
      },
      messages: {
        waitSameStep: '本次提交已暂停。请先读取当前模型步骤中的试算结果，再选择下一次提交。',
        stateChanged: '本次提交已暂停，试算期间路况发生变化。请读取最新路况再决策。',
        pauseWithEvidence: (tool, args, evidence) => [
          '本次提交已暂停。请根据当前路况的试算结果重新选择放行或等待。',
          `${tool} 入参 ${JSON.stringify(args)}`,
          `${tool} 结果 ${JSON.stringify(evidence)}`,
        ].join('\n'),
      },
    }],
  })
}

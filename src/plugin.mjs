import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import {
  breakToolLoop,
  confirmBeforeAction,
  readBeforeEdit,
  reloadAfterCompaction,
  resumeAfterSilentStop,
  verifyBeforeCommit,
} from './index.mjs'

function object(value, label) {
  if (value === undefined || value === null || value === false) return undefined
  if (value === true) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object, true, or false`)
  return value
}

function list(value, label) {
  if (value === undefined || value === null || value === false) return []
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array, false, or omitted`)
  return value
}

function describe(value) {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** Reads the configured canonical files from the agent's working directory. */
function readSources(paths) {
  return (agent) => {
    const root = agent?.session?.header?.cwd
    const sources = []
    for (const path of paths) {
      if (typeof path !== 'string' || !path.trim()) continue
      if (!root && !isAbsolute(path)) continue
      try {
        sources.push({ path, content: readFileSync(root ? join(root, path) : path, 'utf8') })
      } catch {
        // A missing or unreadable source contributes nothing; the context stays unchanged.
      }
    }
    return sources
  }
}

/**
 * Mounts the trajectory guards for the whole profile. Every guard is optional;
 * `false` or an omitted key leaves it unmounted.
 */
export function apply(ctx, config) {
  const settings = config ?? {}
  const mounted = []

  const read = object(settings.readBeforeEdit, 'readBeforeEdit')
  if (read) {
    ctx.plugin(readBeforeEdit(read))
    mounted.push('readBeforeEdit')
  }

  const loop = object(settings.breakToolLoop, 'breakToolLoop')
  if (loop) {
    ctx.plugin(breakToolLoop(loop))
    mounted.push('breakToolLoop')
  }

  if (object(settings.resumeAfterSilentStop, 'resumeAfterSilentStop')) {
    ctx.plugin(resumeAfterSilentStop())
    mounted.push('resumeAfterSilentStop')
  }

  const verify = object(settings.verifyBeforeCommit, 'verifyBeforeCommit')
  if (verify && list(verify.rules, 'verifyBeforeCommit.rules').length > 0) {
    ctx.plugin(verifyBeforeCommit(verify))
    mounted.push('verifyBeforeCommit')
  }

  const reload = object(settings.reloadAfterCompaction, 'reloadAfterCompaction')
  if (reload) {
    const paths = list(reload.paths, 'reloadAfterCompaction.paths').filter((path) => typeof path === 'string' && path.trim())
    if (paths.length > 0) {
      ctx.plugin(reloadAfterCompaction(readSources(paths)))
      mounted.push('reloadAfterCompaction')
    }
  }

  for (const entry of list(settings.confirmBeforeAction, 'confirmBeforeAction')) {
    if (!entry || typeof entry !== 'object' || typeof entry.tool !== 'string' || !entry.tool.trim()) {
      throw new TypeError('confirmBeforeAction entries need a tool name')
    }
    const { tool, matchesArgs, scope } = entry
    if (matchesArgs !== undefined && typeof matchesArgs !== 'function') {
      throw new TypeError(`confirmBeforeAction.${tool}.matchesArgs must be a function`)
    }
    ctx.plugin(confirmBeforeAction({
      tool,
      matchesArgs,
      describeScope: (args) => (typeof scope === 'string' && scope.trim() ? `${scope.trim()} Arguments: ${describe(args)}` : `Arguments: ${describe(args)}`),
    }))
    mounted.push(`confirmBeforeAction:${tool}`)
  }

  if (mounted.length === 0) ctx.logger?.warn?.('trajectory-guards: no guard enabled by config')
  else ctx.logger?.info?.(`trajectory-guards: mounted ${mounted.join(', ')}`)
}

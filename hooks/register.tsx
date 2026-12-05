import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BackgroundItem, Phase, Progress, Step } from '../types'

// Change the tag when Progress's fields change: a value an earlier version
// stored outlives a reload, and the tag declines it.
const EMPTY: Progress = {
  phase: 'idle',
  startedAt: 0,
  endedAt: 0,
  tools: 0,
  current: null,
  agents: 0,
  steps: [],
  background: [],
  wakes: 0,
}
const progress = atom({ plugin: 'task-progress', key: 'progress' } as const, EMPTY, {
  shape: 'progress-2',
})
const now = atom({ plugin: 'task-progress', key: 'now' } as const, 0)

const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
const WRAP_TOOL = 'mcp__ccd_turn__wrap_up'
const QUIET_TOOLS = new Set<string>([PLAN_TOOL, WRAP_TOOL, 'TodoWrite'])
// A task that took at least this long gets a toast when it ends.
const TOAST_AFTER_MS = 30_000
// How long a finished turn waits for Claude Code's end-of-turn report
// (the list of background work) before it decides without it.
const STOP_GRACE_MS = 1500
const LIVE_AGENT = new Set(['pending', 'running', 'waiting'])
// Prompt origins that are a person asking for something new.
const PERSON_ORIGINS = new Set<string | undefined>(['composer', 'bridge', 'sdk'])

// The module's own bookkeeping; a reload starts it over.
type Timer = { cancel: () => void } | undefined
let ticker: Timer
let settleTimer: Timer
let userTyped = false
let stopSeen = false
let awaitingSettle = false
const running = new Map<string, string>() // tool_use_id → tool name (main loop)
const agents = new Set<string>()

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`
  return `${s}s`
}

function shortTool(name: string): string {
  // mcp__server__tool → tool
  const parts = name.split('__')
  return parts.length >= 3 ? parts.slice(2).join('__') : name
}

function asSteps(raw: unknown): Step[] | null {
  if (!Array.isArray(raw)) return null
  return raw.map(item => {
    const one = (item ?? {}) as Record<string, unknown>
    const status = one.status === 'completed' || one.status === 'in_progress' ? one.status : 'pending'
    return { content: String(one.content ?? ''), status }
  })
}

/** What the desktop app's plan tool (or the CLI's TodoWrite) did to the steps. */
export function applyPlan(steps: Step[], tool: string, input: Record<string, unknown>): Step[] {
  if (tool === WRAP_TOOL) {
    return steps.map(s => ({ ...s, status: 'completed' as const }))
  }
  if (tool === 'TodoWrite') {
    return asSteps(input.todos) ?? steps
  }
  const items = asSteps(input.items)
  if (items) return items

  let next = steps.map(s => ({ ...s }))
  const mark = (i: number, status: Step['status']) => {
    const step = next[i]
    if (step) step.status = status
  }
  if (input.advance === true) {
    const at = next.findIndex(s => s.status === 'in_progress')
    if (at >= 0) mark(at, 'completed')
    const after = next.findIndex((s, i) => i > at && s.status === 'pending')
    if (after >= 0) mark(after, 'in_progress')
  }
  if (Array.isArray(input.done)) {
    for (const n of input.done) {
      if (typeof n === 'number') mark(n - 1, 'completed')
    }
  }
  if (typeof input.start === 'number' && next[input.start - 1]) {
    next = next.map(s => (s.status === 'in_progress' ? { ...s, status: 'pending' as const } : s))
    mark(input.start - 1, 'in_progress')
  }
  return next
}

/** "1 subagent, 2 shells" from the background list. */
export function describeBackground(items: BackgroundItem[]): string {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.type, (counts.get(item.type) ?? 0) + 1)
  return [...counts]
    .map(([type, n]) => `${n} ${type}${n === 1 ? '' : 's'}`)
    .join(', ')
}

export function statusLine(p: Progress, at: number): string | undefined {
  const isLive = p.phase === 'running' || p.phase === 'background'
  const elapsed = formatElapsed((isLive ? at : p.endedAt) - p.startedAt)
  const done = p.steps.filter(s => s.status === 'completed').length
  const steps = p.steps.length > 0 ? ` · step ${Math.min(done + 1, p.steps.length)}/${p.steps.length}` : ''
  switch (p.phase) {
    case 'running':
      return `⏳ Working · ${elapsed}${steps}`
    case 'background':
      return `⏳ Still running in the background (${describeBackground(p.background)}) · ${elapsed}`
    case 'done':
      return `✅ Done · ${elapsed}`
    case 'stopped':
      return `⏹ Stopped · ${elapsed}`
    case 'error':
      return `❌ Ended with an error · ${elapsed}`
    default:
      return undefined
  }
}

async function tick($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  await update($, now, () => at)
  $.ui.status(statusLine(await read($, progress), at))
}

function startTicker($: EngineInterface): void {
  ticker?.cancel()
  ticker = $.clock.every(1000, () => void tick($))
  void tick($)
}

function stopTicker(): void {
  ticker?.cancel()
  ticker = undefined
}

/**
 * Decides how a finished turn ended: "background" while Claude Code still
 * reports work in flight, "done" once nothing is left.
 */
async function settle($: EngineInterface): Promise<void> {
  if (!awaitingSettle) return
  awaitingSettle = false
  settleTimer?.cancel()
  settleTimer = undefined

  let background = (await read($, progress)).background
  if (!stopSeen) {
    // No end-of-turn report arrived: fall back to the subagents still running.
    const list = await $.agent.list().catch(() => [])
    background = list
      .filter(a => LIVE_AGENT.has(a.status) && a.teammateId === undefined)
      .map(a => ({ type: 'subagent', description: a.description }))
  }

  const at = await $.clock.now()
  if (background.length > 0) {
    await update($, progress, p => ({ ...p, phase: 'background' as Phase, background, current: null }))
    startTicker($)
    return
  }

  stopTicker()
  const p = await update($, progress, old => ({
    ...old,
    phase: 'done' as Phase,
    background: [],
    endedAt: at,
    current: null,
  }))
  await update($, now, () => at)
  $.ui.status(statusLine(p, at))
  if (at - p.startedAt >= TOAST_AFTER_MS) {
    $.ui.toast(`✅ Task done in ${formatElapsed(at - p.startedAt)}`)
  }
}

async function endTurn($: EngineInterface, reason: string): Promise<void> {
  running.clear()
  if (reason === 'answer') {
    awaitingSettle = true
    if (stopSeen) {
      await settle($)
    } else {
      settleTimer?.cancel()
      settleTimer = $.clock.after(STOP_GRACE_MS, () => void settle($))
    }
    return
  }
  // Interrupted or failed: say so at once.
  awaitingSettle = false
  stopTicker()
  const at = await $.clock.now()
  const phase: Phase = reason === 'aborted' ? 'stopped' : 'error'
  const p = await update($, progress, old => ({ ...old, phase, endedAt: at, current: null }))
  await update($, now, () => at)
  $.ui.status(statusLine(p, at))
}

async function startTurn($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  const typed = userTyped
  userTyped = false
  stopSeen = false
  awaitingSettle = false
  settleTimer?.cancel()
  settleTimer = undefined
  running.clear()
  await update($, now, () => at)
  await update($, progress, p => {
    // A turn nobody typed (background work reporting back, a scheduled wake)
    // continues the task that was still going: same clock, counts and plan.
    const isContinuing = !typed && (p.phase === 'background' || p.phase === 'running')
    return isContinuing
      ? { ...p, phase: 'running' as Phase, current: null }
      : { ...EMPTY, phase: 'running' as Phase, startedAt: at, steps: typed ? [] : p.steps }
  })
  startTicker($)
}

export const register: Register = on => {
  on('prompt.submit', (_$, e, next) => {
    // Only a person's own prompt starts a new task. A background task's
    // notification, a peer session's message or a scheduled wake-up that
    // arrives while work is still going continues the same task.
    if (PERSON_ORIGINS.has(e.origin?.kind) && e.turnId === undefined) userTyped = true
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      agents.add(e.agentId)
      await update($, progress, p => ({ ...p, agents: agents.size }))
      return next(e)
    }
    await startTurn($)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const isMain = e.agentId === undefined
    const tool = e.tool as string
    if (isMain && !QUIET_TOOLS.has(tool)) running.set(e.tool_use_id, shortTool(tool))
    // Never let the progress display hold up or break a tool call.
    await update($, progress, p => ({
      ...p,
      tools: p.tools + 1,
      current: isMain && !QUIET_TOOLS.has(tool) ? shortTool(tool) : p.current,
    })).catch(() => undefined)

    const ran = await next(e)

    try {
      if (isMain && QUIET_TOOLS.has(tool)) {
        const input = e as unknown as Record<string, unknown>
        await update($, progress, p => ({ ...p, steps: applyPlan(p.steps, tool, input) }))
      }
      if (running.delete(e.tool_use_id)) {
        const last = [...running.values()].pop() ?? null
        await update($, progress, p => ({ ...p, current: last }))
      }
    } catch {
      // display only
    }
    return ran
  })

  // Claude Code's end-of-turn report: what background work is still in flight.
  on('classic.Stop', async ($, e, next) => {
    try {
      const background: BackgroundItem[] = (e.background_tasks ?? []).map(t => ({
        type: t.type,
        description: t.description || t.command || t.type,
      }))
      stopSeen = true
      await update($, progress, p => ({ ...p, background, wakes: e.session_crons?.length ?? 0 }))
      await settle($)
    } catch {
      // display only
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      agents.delete(e.agentId)
      await update($, progress, p => ({ ...p, agents: agents.size }))
      return next(e)
    }
    await endTurn($, e.reason)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const p = await read($, progress)
    if (e.props.hasSurvey || p.phase === 'idle') return next(e)

    const at = await read($, now)
    const { Box, Button, Text } = $.ui.resolve(e)
    const isLive = p.phase === 'running' || p.phase === 'background'
    const elapsed = formatElapsed((isLive ? Math.max(at, p.startedAt) : p.endedAt) - p.startedAt)
    const done = p.steps.filter(s => s.status === 'completed').length
    const active = p.steps.find(s => s.status === 'in_progress')

    const head =
      p.phase === 'running'
        ? { mark: '◐ Working', color: 'warning' }
        : p.phase === 'background'
          ? { mark: '◐ Still working in the background', color: 'warning' }
          : p.phase === 'done'
            ? { mark: '✓ Done', color: 'success' }
            : p.phase === 'stopped'
              ? { mark: '■ Stopped', color: 'subtle' }
              : { mark: '✕ Ended with an error', color: 'error' }

    const facts = [
      elapsed,
      `${p.tools} tool call${p.tools === 1 ? '' : 's'}`,
      p.phase === 'background' ? describeBackground(p.background) : null,
      p.phase === 'running' && p.agents > 0 ? `${p.agents} subagent${p.agents === 1 ? '' : 's'} running` : null,
      p.phase === 'running' && p.current ? `now: ${p.current}` : null,
      p.phase === 'done' && p.wakes > 0 ? `wakes again later (${p.wakes} scheduled)` : null,
    ].filter(Boolean)

    const firstJob = p.background[0]

    return (
      <Box flexDirection="column">
        <Box>
          <Text bold color={head.color}>
            {head.mark}
          </Text>
          <Text dimColor> · {facts.join(' · ')} </Text>
          {!isLive && (
            <Button
              key="dismiss"
              label="Dismiss"
              onPress={() => update($, progress, old => ({ ...old, phase: 'idle' as Phase }))}
            />
          )}
        </Box>
        {p.phase === 'background' && firstJob && (
          <Text dimColor>
            Waiting on: {firstJob.description.slice(0, 80)}
            {p.background.length > 1 ? ` (+${p.background.length - 1} more)` : ''}
          </Text>
        )}
        {p.steps.length > 0 && (
          <Text dimColor>
            Steps {done}/{p.steps.length}
            {'  '}
            {p.steps.map(s => (s.status === 'completed' ? '●' : s.status === 'in_progress' ? '◐' : '○')).join(' ')}
            {active && isLive ? `  ${active.content}` : ''}
          </Text>
        )}
      </Box>
    )
  })
}

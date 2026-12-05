import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BackgroundItem, LiveSession, Phase, Progress, Pulse, Step, UsageLimit } from '../types'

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
const pulse = atom({ plugin: 'task-progress', key: 'pulse' } as const, null, { shape: 'pulse-1' })
// How often usage and the machine's sessions are re-read.
const PULSE_MS = 15_000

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
let pulseTimer: Timer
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
  const calls = `${p.tools} tool call${p.tools === 1 ? '' : 's'}`
  switch (p.phase) {
    case 'running':
      return `⏳ Working · ${elapsed}${steps}`
    case 'background':
      return `⏳ Still running in the background (${describeBackground(p.background)}) · ${elapsed}`
    case 'done':
      return `✅ Done · ${elapsed} · ${calls}${p.wakes > 0 ? ' · wakes again later' : ''}`
    case 'stopped':
      return `⏹ Stopped · ${elapsed} · ${calls}`
    case 'error':
      return `❌ Ended with an error · ${elapsed} · ${calls}`
    default:
      return undefined
  }
}

// ── Usage and sessions ────────────────────────────────────────────────────

function limitName(kind: string, isShort = false): string {
  if (kind === 'five_hour') return isShort ? '5h' : '5-hour'
  if (kind === 'seven_day') return isShort ? 'week' : 'Weekly'
  if (kind === 'seven_day_opus') return isShort ? 'week Opus' : 'Weekly (Opus)'
  if (kind === 'seven_day_sonnet') return isShort ? 'week Sonnet' : 'Weekly (Sonnet)'
  if (kind === 'spend_limit') return 'Spend'
  return kind.replace(/_/g, ' ')
}

/** The window closest to its limit: the one worth a glance. */
export function tightest(limits: UsageLimit[]): UsageLimit | undefined {
  return [...limits].sort((a, b) => b.percentUsed - a.percentUsed)[0]
}

export function usageTone(percentUsed: number): 'success' | 'warning' | 'error' {
  return percentUsed >= 90 ? 'error' : percentUsed >= 70 ? 'warning' : 'success'
}

/** "week 35%": the tightest window, as the status line and band show it. */
export function usageChip(limits: UsageLimit[]): string | undefined {
  const top = tightest(limits)
  return top ? `${limitName(top.kind, true)} ${Math.round(top.percentUsed)}%` : undefined
}

export function untilText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

function limitsFile(home: string): string {
  return `${home}/.claude/task-progress/usage.json`
}

// Every running Claude Code session keeps <pid>.json in ~/.claude/sessions
// with its name and whether it is busy.
async function readSessions($: EngineInterface, home: string): Promise<LiveSession[]> {
  const dir = `${home}/.claude/sessions`
  const entries = await $.fs.list(dir).catch(() => [])
  const myId = await $.session.id()
  const rows: (LiveSession & { pid: number })[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    try {
      const d = JSON.parse(await $.fs.read(`${dir}/${entry.name}`))
      if (typeof d.pid !== 'number') continue
      const folder = String(d.cwd ?? '').split('/').pop() ?? ''
      rows.push({ pid: d.pid, name: String(d.name || folder || `pid ${d.pid}`), isBusy: d.status === 'busy', isThis: d.sessionId === myId })
    } catch {
      // half-written; the next pass reads it
    }
  }
  if (rows.length === 0) return []
  // Leave out files a crashed session left behind.
  const ps = await $.process.run(['ps', '-p', rows.map(r => r.pid).join(','), '-o', 'pid=']).catch(() => null)
  const alive = ps ? new Set(ps.stdout.split('\n').map(x => Number(x.trim())).filter(Boolean)) : null
  return rows.filter(r => alive === null || alive.has(r.pid)).map(({ pid: _pid, ...r }) => r)
}

// Limits are account-wide but a session only learns them from its own
// replies, so every session shares its newest reading through one file.
async function readLimits($: EngineInterface, home: string): Promise<{ limits: UsageLimit[]; at: number }> {
  let shared = { limits: [] as UsageLimit[], at: 0 }
  try {
    const d = JSON.parse(await $.fs.read(limitsFile(home)))
    if (Array.isArray(d.limits)) shared = { limits: d.limits, at: Number(d.at) || 0 }
  } catch {
    // no shared reading yet
  }
  if (shared.limits.length > 0) return shared
  const own = await $.session.usage().catch(() => null)
  return own && own.rateLimits.length > 0 ? { limits: own.rateLimits, at: await $.clock.now() } : shared
}

async function refreshPulse($: EngineInterface): Promise<void> {
  try {
    const home = (await $.env.get('HOME')) ?? ''
    const [sessions, lim] = await Promise.all([readSessions($, home), readLimits($, home)])
    const next: Pulse = { limits: lim.limits, limitsAt: lim.at, sessions }
    await update($, pulse, () => next)
    await showStatus($)
  } catch {
    // display only
  }
}

async function showStatus($: EngineInterface, at?: number): Promise<void> {
  const when = at ?? (await read($, now))
  const line = statusLine(await read($, progress), when)
  const chip = usageChip((await read($, pulse))?.limits ?? [])
  $.ui.status(line && chip ? `${line} · ${chip}` : line)
}

async function tick($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  await update($, now, () => at)
  await showStatus($, at)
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
  await showStatus($, at)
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
  await update($, progress, old => ({ ...old, phase, endedAt: at, current: null }))
  await update($, now, () => at)
  await showStatus($, at)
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
  on('session.start', ($, e, next) => {
    pulseTimer?.cancel()
    pulseTimer = $.clock.every(PULSE_MS, () => void refreshPulse($))
    void refreshPulse($)
    return next(e)
  })

  // After each reply the engine has fresh limit figures: share them.
  on('session.measure', async ($, e, next) => {
    try {
      if (e.rateLimits.length > 0) {
        const home = (await $.env.get('HOME')) ?? ''
        const at = await $.clock.now()
        await $.fs.write(limitsFile(home), JSON.stringify({ at, limits: e.rateLimits }))
      }
    } catch {
      // display only
    }
    void refreshPulse($)
    return next(e)
  })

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
    // The band shows only while work is going on. Once a task has ended, the
    // status line under the input box carries the result on its own.
    const isLive = p.phase === 'running' || p.phase === 'background'
    if (e.props.hasSurvey || !isLive) return next(e)

    const at = await read($, now)
    const { Box, Text } = $.ui.resolve(e)
    const elapsed = formatElapsed(Math.max(at, p.startedAt) - p.startedAt)
    const done = p.steps.filter(s => s.status === 'completed').length
    const active = p.steps.find(s => s.status === 'in_progress')

    const head =
      p.phase === 'running'
        ? { mark: '◐ Working', color: 'warning' }
        : { mark: '◐ Still working in the background', color: 'warning' }

    const facts = [
      elapsed,
      `${p.tools} tool call${p.tools === 1 ? '' : 's'}`,
      p.phase === 'background' ? describeBackground(p.background) : null,
      p.phase === 'running' && p.agents > 0 ? `${p.agents} subagent${p.agents === 1 ? '' : 's'} running` : null,
      p.phase === 'running' && p.current ? `now: ${p.current}` : null,
    ].filter(Boolean)

    const firstJob = p.background[0]
    const usage = await read($, pulse)
    const top = tightest(usage?.limits ?? [])
    const busy = usage?.sessions.filter(x => x.isBusy) ?? []
    const idle = (usage?.sessions.length ?? 0) - busy.length

    return (
      <Box key="task-progress-band" flexDirection="column">
        <Box>
          <Text bold color={head.color}>
            {head.mark}
          </Text>
          <Text dimColor> · {facts.join(' · ')}</Text>
          {top && (
            <Text>
              <Text dimColor>{'  │  '}</Text>
              <Text color={usageTone(top.percentUsed)} bold hover={{ underline: true }}>
                {usageChip([top])}
              </Text>
              <Text dimColor> used</Text>
            </Text>
          )}
        </Box>
        {usage && (
          <Box display="none" hover={{ display: 'flex' }} flexDirection="column">
            {[...usage.limits]
              .sort((x, y) => y.percentUsed - x.percentUsed)
              .map(l => (
                <Text dimColor>
                  {limitName(l.kind)}{' '}
                  <Text color={usageTone(l.percentUsed)}>{Math.round(l.percentUsed)}% used</Text>
                  {l.resetsAt ? ` · resets in ${untilText(Date.parse(l.resetsAt) - at)}` : ''}
                </Text>
              ))}
            {usage.limits.length === 0 && <Text dimColor>Usage: no reading yet</Text>}
            <Text dimColor>
              Sessions: {busy.length} working · {idle} idle
              {busy.length > 0
                ? `  (${busy
                    .slice(0, 3)
                    .map(x => (x.isThis ? 'this one' : x.name.slice(0, 28)))
                    .join(', ')}${busy.length > 3 ? ', …' : ''})`
                : ''}
            </Text>
          </Box>
        )}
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
            {active ? `  ${active.content}` : ''}
          </Text>
        )}
      </Box>
    )
  })
}

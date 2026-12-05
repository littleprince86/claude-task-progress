import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Phase, Progress, Step } from '../types'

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
}
const progress = atom({ plugin: 'task-progress', key: 'progress' } as const, EMPTY, {
  shape: 'progress-1',
})
const now = atom({ plugin: 'task-progress', key: 'now' } as const, 0)

const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
const WRAP_TOOL = 'mcp__ccd_turn__wrap_up'
const QUIET_TOOLS = new Set<string>([PLAN_TOOL, WRAP_TOOL, 'TodoWrite'])
// A task that took at least this long gets a toast when it ends.
const TOAST_AFTER_MS = 30_000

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

export function statusLine(p: Progress, at: number): string | undefined {
  const elapsed = formatElapsed((p.phase === 'running' ? at : p.endedAt) - p.startedAt)
  const done = p.steps.filter(s => s.status === 'completed').length
  const steps = p.steps.length > 0 ? ` · step ${Math.min(done + 1, p.steps.length)}/${p.steps.length}` : ''
  switch (p.phase) {
    case 'running':
      return `⏳ Working · ${elapsed}${steps}`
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

export const register: Register = on => {
  let ticker: { cancel: () => void } | null = null
  const running = new Map<string, string>() // tool_use_id → tool name (main loop)
  const agents = new Set<string>()

  const stopTicker = () => {
    ticker?.cancel()
    ticker = null
  }

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) {
      agents.add(e.agentId)
      await update($, progress, p => ({ ...p, agents: agents.size }))
      return next(e)
    }
    const at = await $.clock.now()
    running.clear()
    await update($, now, () => at)
    await update($, progress, p => ({
      ...EMPTY,
      phase: 'running' as Phase,
      startedAt: at,
      // A continuation turn (no typed text) keeps the plan it was working on.
      steps: e.text === '' ? p.steps : [],
    }))
    stopTicker()
    ticker = $.clock.every(1000, () => void tick($))
    void tick($)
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

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      agents.delete(e.agentId)
      await update($, progress, p => ({ ...p, agents: agents.size }))
      return next(e)
    }
    stopTicker()
    running.clear()
    const at = await $.clock.now()
    const phase: Phase = e.reason === 'answer' ? 'done' : e.reason === 'aborted' ? 'stopped' : 'error'
    const p = await update($, progress, old => ({ ...old, phase, endedAt: at, current: null }))
    await update($, now, () => at)
    $.ui.status(statusLine(p, at))
    if (phase === 'done' && at - p.startedAt >= TOAST_AFTER_MS) {
      $.ui.toast(`✅ Task done in ${formatElapsed(at - p.startedAt)}`)
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const p = await read($, progress)
    if (e.props.hasSurvey || p.phase === 'idle') return next(e)

    const at = await read($, now)
    const { Box, Button, Text } = $.ui.resolve(e)
    const elapsed = formatElapsed((p.phase === 'running' ? Math.max(at, p.startedAt) : p.endedAt) - p.startedAt)
    const done = p.steps.filter(s => s.status === 'completed').length
    const active = p.steps.find(s => s.status === 'in_progress')

    const head =
      p.phase === 'running'
        ? { mark: '◐ Working', color: 'warning' }
        : p.phase === 'done'
          ? { mark: '✓ Done', color: 'success' }
          : p.phase === 'stopped'
            ? { mark: '■ Stopped', color: 'subtle' }
            : { mark: '✕ Ended with an error', color: 'error' }

    const facts = [
      elapsed,
      `${p.tools} tool call${p.tools === 1 ? '' : 's'}`,
      p.agents > 0 ? `${p.agents} subagent${p.agents === 1 ? '' : 's'} running` : null,
      p.phase === 'running' && p.current ? `now: ${p.current}` : null,
    ].filter(Boolean)

    return (
      <Box flexDirection="column">
        <Box>
          <Text bold color={head.color}>
            {head.mark}
          </Text>
          <Text dimColor> · {facts.join(' · ')} </Text>
          {p.phase !== 'running' && (
            <Button
              key="dismiss"
              label="Dismiss"
              onPress={() => update($, progress, old => ({ ...old, phase: 'idle' as Phase }))}
            />
          )}
        </Box>
        {p.steps.length > 0 && (
          <Text dimColor>
            Steps {done}/{p.steps.length}
            {'  '}
            {p.steps.map(s => (s.status === 'completed' ? '●' : s.status === 'in_progress' ? '◐' : '○')).join(' ')}
            {active && p.phase === 'running' ? `  ${active.content}` : ''}
          </Text>
        )}
      </Box>
    )
  })
}

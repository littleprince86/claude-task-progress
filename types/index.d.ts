export type Step = { content: string; status: 'pending' | 'in_progress' | 'completed' }

/**
 * `background`: Claude's reply has ended but work it started in the background
 * (a subagent, a background shell, a monitor, a workflow) is still running.
 */
export type Phase = 'idle' | 'running' | 'background' | 'done' | 'stopped' | 'error'

export type BackgroundItem = { type: string; description: string }

export type Progress = {
  phase: Phase
  startedAt: number
  endedAt: number
  tools: number
  current: string | null
  agents: number
  steps: Step[]
  /** In-flight background work as Claude Code last reported it. */
  background: BackgroundItem[]
  /** Scheduled wake-ups (ScheduleWakeup, /loop) that will start a turn later. */
  wakes: number
}

declare module 'claude-code' {
  interface PluginState {
    'task-progress': { progress: Shaped<Progress>; now: number }
  }
}

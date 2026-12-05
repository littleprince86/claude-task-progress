export type Step = { content: string; status: 'pending' | 'in_progress' | 'completed' }

export type Phase = 'idle' | 'running' | 'done' | 'stopped' | 'error'

export type Progress = {
  phase: Phase
  startedAt: number
  endedAt: number
  tools: number
  current: string | null
  agents: number
  steps: Step[]
}

declare module 'claude-code' {
  interface PluginState {
    'task-progress': { progress: Shaped<Progress>; now: number }
  }
}

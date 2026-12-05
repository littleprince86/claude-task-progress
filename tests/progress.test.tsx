import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'task-progress',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const ENDED = { answer: 'ok', durationMs: 1000, isAborted: false } as const

const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })

// Nothing sits beneath the plugin in a test: these hooks stand for the engine.
function engine(on: On, liveAgents: { description: string }[] = []) {
  const state = {
    clock: mock.clock(on, { now: 1_000_000 }),
    toasts: [] as string[],
    status: undefined as string | undefined,
  }
  on('ui.status', (_, e) => ((state.status = e.text), { value: undefined }))
  on('ui.toast', (_, e) => (state.toasts.push(String(e.text)), { value: undefined }))
  on('agent.list', () => ({
    value: liveAgents.map((a, i) => ({ id: `a${i}`, type: 'general-purpose', status: 'running', ...a })) as never,
  }))
  on('tool.call', () => ({ result: {} }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: 'ok' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('classic.Stop', () => ({}))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  return state
}

const SURFACES = ['terminal', 'desktop'] as const

test('the band says working, then done', async ($, on) => {
  const state = engine(on)

  await $.prompt.submit(typed('do it'))
  await $.turn.start({ text: 'do it', turnId: 't1' })
  await $.tool.call({
    tool: 'mcp__ccd_turn__update_plan',
    items: [
      { content: 'Look around', status: 'completed' },
      { content: 'Make the change', status: 'in_progress' },
    ],
  })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Working/ }))?.text).toContain('Working')
    expect((await ui.find({ type: 'Text', text: /tool call/ }))?.text).toContain('2 tool calls')
    expect((await ui.find({ type: 'Text', text: /Steps/ }))?.text).toContain('Steps 1/2')
    await ui.unmount()
  }

  await state.clock.advance(95_000)
  await $.turn.complete({ turnId: 't1', reason: 'answer', ...ENDED })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })

  // Once done the band above the input box is gone: the status line under it
  // carries the result alone.
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  }
  expect(state.status).toBe('✅ Done · 1m 35s · 2 tool calls')
  expect(state.toasts).toEqual(['✅ Task done in 1m 35s'])
})

test('a reply that leaves background work running is not done', async ($, on) => {
  const state = engine(on)

  await $.prompt.submit(typed('build it'))
  await $.turn.start({ text: 'build it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await state.clock.advance(60_000)

  // The reply ends, but a builder subagent is still running.
  await $.turn.complete({ turnId: 't1', reason: 'answer', ...ENDED })
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [
      { id: 'a1', type: 'subagent', status: 'running', description: 'Add Learn pages to reasoning lessons' },
    ],
  })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /Done/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /background/ }))?.text).toContain('Still working in the background')
    expect((await ui.find({ type: 'Text', text: /Waiting on/ }))?.text).toContain('Add Learn pages')
    await ui.unmount()
  }
  expect(state.toasts).toEqual([])

  // The builder reports back: its notification continues the same task.
  await state.clock.advance(120_000)
  await $.prompt.submit({ text: '<task-notification>', wait: false, origin: { kind: 'task-notification' } })
  await $.turn.start({ text: '', turnId: 't2' })
  await $.tool.call({ tool: 'Bash', command: 'npm run build' })
  await state.clock.advance(30_000)
  await $.turn.complete({ turnId: 't2', reason: 'answer', ...ENDED })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })

  // One clock for the whole task: 60 s + 120 s + 30 s.
  expect(state.status).toBe('✅ Done · 3m 30s · 2 tool calls')
  expect(state.toasts).toEqual(['✅ Task done in 3m 30s'])
})

test('an interrupted turn says stopped at once', async ($, on) => {
  const state = engine(on)

  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', reason: 'aborted', ...ENDED, isAborted: true })

  expect(state.status).toBe('⏹ Stopped · 0s · 0 tool calls')
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('with no end-of-turn report, running subagents still count', async ($, on) => {
  const state = engine(on, [{ description: 'Builder for the reasoning lessons' }])

  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', reason: 'answer', ...ENDED })
  await state.clock.advance(2_000)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Waiting on/ }))?.text).toContain('Builder for the reasoning lessons')
  await ui.unmount()
})

test('the end-of-turn report may come before the turn ends', async ($, on) => {
  engine(on)

  await $.prompt.submit(typed('go'))
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.classic.Stop({
    stop_hook_active: false,
    background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: '', command: 'npm run dev' }],
  })
  await $.turn.complete({ turnId: 't1', reason: 'answer', ...ENDED })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /Waiting on/ }))?.text).toContain('npm run dev')
  await ui.unmount()
})

test('usage waits for the task to end; the band shows sessions on hover', async ($, on) => {
  const state = engine(on)
  const resets = new Date(1_000_000 + 2 * 3_600_000).toISOString()
  const files: Record<string, string> = {
    '/h/.claude/task-progress/usage.json': JSON.stringify({
      at: 1_000_000,
      limits: [
        { kind: 'five_hour', percentUsed: 12, resetsAt: resets },
        { kind: 'seven_day', percentUsed: 74 },
      ],
    }),
    '/h/.claude/sessions/1.json': JSON.stringify({ pid: 1, sessionId: 'me', name: 'This one', status: 'busy' }),
    '/h/.claude/sessions/2.json': JSON.stringify({ pid: 2, sessionId: 'x', name: 'Docs site', status: 'busy' }),
    '/h/.claude/sessions/3.json': JSON.stringify({ pid: 3, sessionId: 'y', name: 'Build tool', status: 'idle' }),
    // A session that crashed and left its file behind.
    '/h/.claude/sessions/4.json': JSON.stringify({ pid: 4, sessionId: 'z', name: 'Gone', status: 'busy' }),
  }
  mock.env(on, { HOME: '/h' })
  on('session.id', () => ({ value: 'me' }))
  on('fs.list', () => ({
    value: ['1.json', '2.json', '3.json', '4.json'].map(name => ({ name, kind: 'file', size: 1, mtimeMs: 0, isLink: false })) as never,
  }))
  on('fs.read', (_, e) => {
    const text = files[e.path]
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '1\n2\n3\n', stderr: '' } as never }))
  on('session.start', (_, e) => ({ cwd: e.cwd }) as never)

  await $.session.start({ cwd: '/h', surface: null, isInteractive: true } as never)
  await $.prompt.submit(typed('do it'))
  await $.turn.start({ text: 'do it', turnId: 't1' })
  await state.clock.settle()

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /74%/ })).toBeUndefined()
    const sessions = (await ui.find({ type: 'Text', text: /Sessions/ }))?.text
    expect(sessions).toContain('2 working · 1 idle')
    expect(sessions).toContain('this one, Docs site')
    await ui.unmount()
  }
  expect(state.status).not.toContain('74%')

  await $.turn.complete({ turnId: 't1', reason: 'answer', ...ENDED })
  await $.classic.Stop({ stop_hook_active: false, background_tasks: [] })
  expect(state.status).toBe('✅ Done · 0s · 0 tool calls · week 74%')
})

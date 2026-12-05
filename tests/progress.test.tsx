import { expect, test } from 'claude-code/testing'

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

test('the band says working, then done', async ($, on) => {
  let clock = 1_000_000
  on('clock.now', () => ({ value: clock }))
  const toasts: string[] = []
  on('clock.every', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => (toasts.push(String(e.text)), { value: undefined }))
  on('tool.call', () => ({ result: {} }))
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: 'ok' }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  await $.turn.start({ text: 'do it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Working/ }))?.text).toContain('Working')
    expect((await ui.find({ type: 'Text', text: /tool call/ }))?.text).toContain('1 tool call')
    await ui.unmount()
  }

  clock += 95_000
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: 'ok', durationMs: 1000, isAborted: false })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Done/ }))?.text).toContain('Done')
    expect((await ui.find({ type: 'Text', text: /1m 35s/ }))?.text).toContain('1m 35s')
    await ui.unmount()
  }
  expect(toasts[0]).toContain('Task done in 1m 35s')

  // Dismiss hides the band until the next task starts.
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'dismiss' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

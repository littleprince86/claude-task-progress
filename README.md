# task-progress

A Claude Code mod that shows, at a glance, whether Claude is still working on your task or has finished.

While Claude works, a small band sits just above the prompt box; when it finishes, the band goes away and the result stays in the status line below the box:

| While Claude works (band above the input box) | When it finishes (status line under it) |
| --- | --- |
| `◐ Working · 1m 12s · 8 tool calls · now: Bash` | `✅ Done · 2m 04s · 14 tool calls` |

- **Live timer** that counts up every second while Claude works.
- **Tool calls** made so far, and the tool running right now.
- **Subagents** that are still running, if any.
- **Plan steps**: while Claude works with a task list, a second line shows `Steps 2/3  ● ◐ ○` and the step in progress.
- **Background work counts**: when Claude's reply ends but something it started is still running (a background subagent, a background shell, a monitor), the band says `◐ Still working in the background · 1 subagent` with what it is waiting on, and only says `✅ Done` once that work has finished too. Its report-back continues the same task: one clock, one count.
- **How it ended**, in the status line: `✅ Done`, `⏹ Stopped` (you interrupted it) or `❌ Ended with an error`.
- **A toast** ("✅ Task done in 2m 04s") when a task that took 30 seconds or more finishes, so you notice even if you looked away.
- **Once a task ends**, the band goes away and the status line under the input box keeps the result: `✅ Done · 2m 04s · 14 tool calls`.
- **Usage %** once a task ends: the status line adds your usage window closest to its limit, e.g. `✅ Done · 2m 04s · 14 tool calls · week 35%`. It is left out while Claude works. Usage is read from Claude's own replies, so it can be a few minutes old, and it is empty when you pay per token instead of on a plan.
- **Sessions on hover**: hover the band while Claude works to see how many Claude sessions on this computer are working or idle.

It works in the terminal and in the Claude desktop app. It only displays progress: it never blocks, changes or slows down anything Claude does.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install task-progress --marketplace littleprince86/claude-task-progress
```

Answer `y` to add the marketplace, then pick a scope (**user** puts it in all your sessions).

From a shell:

```bash
claude plugin install task-progress --marketplace littleprince86/claude-task-progress
```

In the Claude desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `littleprince86/claude-task-progress`, then **Add plugin**.

The band appears in sessions started after the install (or after `/reload-plugins` in an open one).

## Turn it off or remove it

```bash
claude plugin disable task-progress@claude-task-progress
claude plugin uninstall task-progress@claude-task-progress
```

## Update

```bash
claude plugin update task-progress@claude-task-progress
```

## Requirements

A Claude Code version that supports mods (hooks modules in plugins). This was built and tested on Claude Code 2.1.330.

## Limits

The band sees the work of its own session. A separate Claude session that this one started (in the desktop app, a "side session") is not this session's background work, so it does not keep the band on "still working"; check that session's own row.

## How it works

The mod is one hooks module, [`hooks/register.tsx`](hooks/register.tsx). It listens for a turn starting and ending, for each tool call, for Claude Code's end-of-turn report of background work still in flight, and for the plan tool (`TodoWrite` in the terminal, the task list in the desktop app), keeps a small progress record, and draws the band above the prompt. The test in [`tests/`](tests) runs with `claude plugin test .`.

## License

[MIT](LICENSE)

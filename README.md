# task-progress

A Claude Code mod that shows, at a glance, whether Claude is still working on your task or has finished.

A small band sits just above the prompt box:

| While Claude works | When it finishes |
| --- | --- |
| `◐ Working · 1m 12s · 8 tool calls · now: Bash` | `✓ Done · 2m 04s · 14 tool calls` |

- **Live timer** that counts up every second while Claude works.
- **Tool calls** made so far, and the tool running right now.
- **Subagents** that are still running, if any.
- **Plan steps**: when Claude keeps a task list, a second line shows `Steps 2/3  ● ◐ ○` and the step in progress.
- **How it ended**: `✓ Done`, `■ Stopped` (you interrupted it) or `✕ Ended with an error`.
- **A toast** ("✅ Task done in 2m 04s") when a task that took 30 seconds or more finishes, so you notice even if you looked away.
- A **Dismiss** button hides the band until the next task starts.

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

## How it works

The mod is one hooks module, [`hooks/register.tsx`](hooks/register.tsx). It listens for a turn starting and ending, for each tool call, and for the plan tool (`TodoWrite` in the terminal, the task list in the desktop app), keeps a small progress record, and draws the band above the prompt. The test in [`tests/`](tests) runs with `claude plugin test .`.

## License

[MIT](LICENSE)

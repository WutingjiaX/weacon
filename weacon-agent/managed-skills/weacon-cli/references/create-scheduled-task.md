---
name: create-scheduled-task
description: 本人定时任务：创建一次/每天/每周/分钟间隔任务，间隔支持现在或定时开始、定时终止或永久、次数限制；查改、立即运行、暂停恢复、删除；创建绑定当前 Chat 的 Task，管理可跨本人 Task/DevBox/AI Agent。
---

# Manage Scheduled Tasks

Use `weacon-agent schedule` to manage schedules owned by the current Weacon user.
Creation binds a schedule to the current Task, DevBox, and AI Agent. Listing and
subsequent mutations are owner-wide, including schedules targeting other Tasks,
DevBoxes, AI Agents, or requirements. Commands derive the owner from trusted Task
context. Never pass or infer these identities, and do not use these commands
outside a Weacon Chat.

All trigger times use `Asia/Shanghai`. Ask the user only when the target schedule,
execution mode, time, or interval stopping condition is missing or ambiguous.
Always use `--json` and report the affected
schedule ID, state or next run time, plus a link under the configured Weacon base URL if known. Replace the placeholder with the actual deployment URL.

```markdown
[查看定时任务](<WEACON_PUBLIC_URL>/scheduled-tasks?schedule=<schedule_id>)
```

## Create

Collect a name, a self-contained prompt, and one trigger mode. Generate one UUID
request ID and reuse it if the same create request must be retried.

```bash
# Once; the wall-clock time must be in the future.
weacon-agent schedule create --name "Release check" --prompt "Check the release status and notify me with the result." --once "YYYY-MM-DD HH:mm" --request-id "<uuid>" --json

# Daily.
weacon-agent schedule create --name "Daily project review" --prompt "Review the current project, summarize progress and blockers, then notify me." --daily --at "09:30" --request-id "<uuid>" --json

# Weekly; use a lowercase English weekday.
weacon-agent schedule create --name "Weekly project review" --prompt "Summarize this week's project changes and risks." --weekly monday --at "10:00" --request-id "<uuid>" --json
```

Do not combine `--once` with `--at`, `--daily`, or `--weekly`. If an upstream
monitoring workflow explicitly supplies a poll task ID, add
`--polltask-id "<polltask_id>"`; never infer it. Ordinary schedules omit it.

## Interval schedules

Use the Platform interval rule for a fixed cadence. Convert the interval to a
positive whole number of minutes. Pass `--start-at now` when the user wants to
start now, or pass an explicit Shanghai date and time. Use `--end-at permanent`
when the user wants no end date. Resolve relative dates once and use the same
flags and request ID on retry.

```bash
weacon-agent schedule create --name "Monitor release" --prompt "Check the release and report the current status." --interval 10 --start-at now --end-at "YYYY-MM-DD HH:mm" --request-id "<uuid>" --json
weacon-agent schedule create --name "Check queue" --prompt "Report the current queue status." --interval 60 --start-at "YYYY-MM-DD HH:mm" --end-at permanent --request-id "<uuid>" --json
```

The start minute is the first slot. Later slots stay aligned to that start,
including after a pause. A slot can land in the end minute. Platform can recover
the latest missed slot while the rule is still within its time window. Use the
original task and output instructions as the prompt. Platform migration 080 and
an updated Agent are required for these flags.

### Explicit maximum execution count

If the user gives an execution count, keep the existing one-time chain. Create
only one run now, then have each run schedule its successor as described below.
Use the user-supplied positive integer and, if given, the absolute Shanghai
deadline. When both are present, stop as soon as either is reached. Preserve the
same bounds throughout the chain. Successor creation is already authorized.

Read the actual current time to compute the first trigger as now + interval.
After each execution, compute the successor as the then-current time + interval,
so the interval is a delay after execution finishes. `--once` has minute precision:
round up to the next minute if needed, and explain this precision when relevant.
Do not create a first run or successor whose trigger is at or after the deadline.
If no first run fits, explain that and ask the user to adjust the interval or bound.

Put all execution and continuation information directly in every `--prompt`:

- The full original task description, required inputs, and output instructions;
  do not rely on the originating conversation, external prompt files, or "same as
  last time" references.
- The schedule name, interval, time zone, absolute deadline (if any), maximum
  execution count (if any), and current execution number, starting at 1.
- The instructions to check the bounds, execute the task, and invoke
  `weacon-cli` 的定时任务文档 / `weacon-agent schedule create --once` at the end to
  create a successor only while the bounds allow it.

At the start of each run, stop without executing or scheduling anything if the
actual current time is at or after the deadline, or the execution number exceeds
the maximum. Otherwise attempt the task once; this run counts even if the task
fails. At the end, stop if the current number has reached the maximum or the
deadline has arrived. Otherwise compute the next trigger, check it against the
deadline, and create one successor with current execution number + 1. Preserve
the entire prompt, including these continuation instructions and unchanged
bounds, replacing only the execution number; do not nest previous prompts.
Use one new UUID request ID per successor and reuse it, the trigger time, and
the same prompt on retries of that creation. Report creation failures rather
than claiming the chain will continue.

Use this prompt template, filling in the values and writing `none` only for an
unused bound. Keep both the task and the continuation instructions in every copy:

```text
Task: <full user task, inputs, and output instructions>
Schedule name: <name>
Interval: <duration, for example 10 minutes or 1 hour>
Time zone: Asia/Shanghai
Deadline (exclusive): <absolute Shanghai timestamp, or none>
Maximum executions: <positive integer, or none>
Current execution number: 1

Read the actual current time. If the deadline has arrived or the current
execution number exceeds the maximum, stop without executing or creating a task.
Otherwise execute the Task above once, counting this attempt even if it fails.
At the end, read the current time again. If the deadline has arrived or the
current execution number has reached the maximum, stop and report the reason.
Otherwise calculate next trigger = current time + Interval, rounded up to minute
precision. If that trigger is at or after the deadline, stop and report the reason.
If continuation is allowed, use the weacon-cli skill and read references/create-scheduled-task.md again to
create exactly one one-time schedule using:
weacon-agent schedule create --name <Schedule name> --prompt <full successor prompt> --once "YYYY-MM-DD HH:mm" --request-id <new UUID> --json
Pass this entire prompt as the successor prompt, preserving the full Task,
Interval, bounds, and all continuation instructions. Change only Current
execution number to its current value + 1. Reuse the same UUID, trigger time,
and successor prompt on retries of this creation. Report the returned schedule
ID and next run time with its scheduled-tasks link, or report creation failure.
```

For example, "every 10 minutes, at most 3 times" creates a first prompt with
number 1, which creates number 2 after execution; number 2 creates number 3;
number 3 executes and stops. For a deadline-only chain, keep incrementing the
execution number and preserve the original deadline in every successor prompt.

## Find a schedule

List schedules when the user has not supplied an exact schedule ID or when a name
could match more than one schedule:

```bash
weacon-agent schedule list --json
```

The list contains every undeleted schedule owned by the current user, without
filtering by Task, DevBox, AI Agent, provider, or target type. If multiple items
match the user's description, ask which one they mean before mutating it.

## Edit

Pass only fields the user asked to change; omitted fields and the schedule's
existing execution target remain unchanged.

```bash
weacon-agent schedule update <schedule-id> --name "New name" --json
weacon-agent schedule update <schedule-id> --prompt "New self-contained prompt." --json
weacon-agent schedule update <schedule-id> --at "14:30" --json
weacon-agent schedule update <schedule-id> --once "YYYY-MM-DD HH:mm" --json
weacon-agent schedule update <schedule-id> --daily --at "09:30" --json
weacon-agent schedule update <schedule-id> --weekly friday --at "17:00" --json
weacon-agent schedule update <schedule-id> --interval 15 --start-at now --end-at permanent --json
weacon-agent schedule update <schedule-id> --end-at "YYYY-MM-DD HH:mm" --json
```

At most one of `--once`, `--daily`, `--weekly`, and `--interval` may be present.
Changing to an interval schedule requires `--interval` and `--start-at`.
An existing interval schedule allows changing any of `--interval`, `--start-at`,
or `--end-at` individually. Changing to a daily or weekly schedule requires
`--at`. Editing does not implicitly enable a
disabled schedule. An already-consumed one-time schedule must first receive a new
future `--once` time before it can be enabled.

## Enable, disable, or delete

```bash
weacon-agent schedule enable <schedule-id> --json
weacon-agent schedule disable <schedule-id> --json
weacon-agent schedule delete <schedule-id> --json
```

Enable or disable when the user asks to resume or pause a schedule. Delete only
when the user explicitly asks to remove the resolved schedule. Deletion is a soft
delete: configuration disappears from active lists, while execution history is
retained.

## Trigger now

When explicitly asked to run a schedule immediately, resolve its ID using `list`
if necessary, generate one UUID, and reuse that UUID on any retry:

```bash
weacon-agent schedule trigger <schedule-id> --request-id "<uuid>" --json
```

This creates one additional run using the saved configuration. It does not enable
a paused schedule, advance the next automatic run, or consume a one-time plan.
Previously consumed one-time schedules can also be run manually. An unfinished
manual run (including unknown dispatch state) blocks another new manual request.
An accepted response contains `runId`, `status`, `scheduleId`, and `requestId`;
report acceptance, not completion. Inspect execution history for the result.
Do not work around a rejection by changing the schedule time or creating a new schedule.
Upgrade Platform first (migration 062), then Agent for this command.

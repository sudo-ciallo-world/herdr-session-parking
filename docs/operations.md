# Design, recovery and test notes

> Written while running this on my own PC, so paths and task names are from there. Start with the [README](../README.md).

Drag an Agent from below to above its workspace's retention separator to park it. This is
independent of its display name or whether it was started manually, from the
phone, or through TaskQuay.

Below the separator is the running area: dragging a parked Codex, Claude or OMP
there automatically resumes the saved conversation through the Enter wake path,
without sending a new message. Pending parking is cancelled there. The listener
also checks this on startup and reconnect; each parked waiter gets at most one
automatic Enter, so repeated move events cannot submit a second input.

Each local workspace containing Agents gets its own separator. Existing parked
tabs stay above it; active tabs start below it. Herdr's workspace-local drag
ordering works without moving conversations or changing their working directory.
Workspace order no longer determines whether a conversation is retained.
Additional workspaces named `debug+dev`, including launcher-created workspaces,
do not get retention separators. Only the first `debug+dev` workspace owns that
boundary; stale separator-only tabs in the additional workspaces are removed.
The `Vikunja Task Queue` separator also stays when the queue is empty. Deleting
that workspace is respected; the listener never recreates a workspace.

Completed Codex, Claude and supported OMP sessions save their original pane, title,
session UUID, history and launch settings, then exit their dedicated processes.
Press Enter in the parked prompt to reopen the conversation. Text entered at
that prompt becomes the first message after resuming; `/wake` opens without
submitting a message.

Verified on 2026-10-29: one real Claude session and two OMP sessions (a new
deepseek session and an existing Gemini session) crossed above the retention line,
showed the parked prompt, resumed the same conversation with Enter and parked
again. No message or model request was submitted; Claude model/effort/permissions
and both OMP runtime model/effort displays were retained. A separate Claude pane
with an unsent draft and background shells remained live. Evidence is in
`runtime/multi-agent-parking-verification.json`. A named, isolated server also
verified Claude waiter cold recovery and duplicate prevention in
`runtime/parking-test-1d45b2f4ed/result.json`.

Moves received during asynchronous preflight or sidebar sorting retain their
pre-drag position until the next reconciliation. Waking and promptly dragging
back above the line cannot silently lose the parking request.

## Closing and restarting Herdr

Parked conversations above the separator remain parked after closing Herdr or restarting Windows.
Herdr saves their tabs, split layout, labels and waiter startup commands. The
parking journal keeps the conversation history reference and exact wake settings.
Startup binds the waiter to the restored pane and its new shell, rather than
requiring the terminal ID or process ID from the previous Windows session.
Restoring a parked prompt does not wake the Agent or submit a conversation message.

The login listener also checks the journals when it starts or reconnects. Layout
and drag handling run independently of recovery. Recovery uses four workers and
one inventory per batch; closed and ended journals are skipped without per-record
CLI launches. Local pipe reads and metadata calls avoid repeated CLI startup.
A restored shell that is still starting is checked up to four times, 15 seconds
apart. Live Agents, ordinary drafts, closed panes and already-awake journals are
not replaced. A second waiter cannot acquire the same conversation's ownership
lock. Journal writes flush before atomic replacement.

Retention and local/cloud separators are recovered from their saved, single-pane
tab labels when transient metadata is missing. Their existing tabs are reused.
Idle and parked retained tabs keep their order; resumed active tabs return below
the separator. `startup_recovery`, `startup_attempts` and `last_error` in
`runtime/watcher-state.json` show the actual recovery results.

A known old PSReadLine crash can leave a partial waiter startup command on screen.
Recovery requires the exact saved command and its crash trace, saves the fragment,
and checks the owning ConPTY before replacing it. Unrelated input is left intact.

Verified on 2026-10-24:

- Restored all nine failed production parked sessions, preserving their session
  IDs, exact launch settings, pane/tab identity, live labels and retained order.
  Their waiter commands are present in Herdr's on-disk `session.json`.
- Rehydrated both retention separators and the local/cloud separator in place.
  Restarted only `HerdrSessionParking`; the production Herdr server/client stayed
  running. An existing pending parking request completed after listener recovery.
- A disposable named server passed graceful shutdown, abrupt server termination
  with its owned children removed, cold restart, listener restart and Enter-to-wake.
  Each cold restart retained the layout and settings, replaced terminal/shell
  identities, restored one waiter and both separators without duplication, and
  did not wake the fixture or send a message. Enter passed the exact saved arguments
  to a harmless local fixture.
- Actual Windows shutdown was not performed.

Evidence: `runtime/restart-recovery-verification.json` and
`runtime/parking-test-caed6d7c6d/result.json`. Repeat the isolated process test with
`C:\Python314\python.exe verify_restart.py`; it does not stop the default server or
call any model service. Test-only files remain under `runtime/parking-test-*`.

When Enter or `/wake` restores a saved Codex session, the waiter resolves the
shared `herdr-codex-updater` preflight. Only a successfully verified release starts,
with the saved session UUID and launch arguments; the individual update menu is
then suppressed. This takes effect on the next wake, including waiters already
refreshed to prompt version 4. A new release can require a lengthy native build to
preserve the local model/Fast and hidden-hook patches; that build runs in the
background and the conversation wakes on the current prepared release meanwhile.
If no prepared release exists and preparation fails, the
conversation stays parked and reports the error. Merely restoring the parked
prompt performs no upgrade and does not wake the conversation. The printed
native recovery command remains an explicit recovery route to the saved binary.
Waiting-for-reply sessions, drafts and unsupported Agent launch configurations
stay interactive while parking is pending. They are not labeled as asleep and
their processes are not frozen. Once a supported session completes with an empty
composer, the listener can save it and show the Enter-to-resume prompt.
Moving it below the separator cancels the pending request and wakes it if already
parked. Parking rechecks the live position before stopping the Agent.

The six selected panes are recorded in `runtime/manifest.json`. Other agents,
shared FastCtx runtime hosts and independent services are preserved.
No global idle timeout or automatic task continuation is added.

```powershell
C:\Python314\python.exe X:\projects\research-build\herdr-session-parking\parking.py prepare --output X:\projects\research-build\herdr-session-parking\runtime\manifest.json
C:\Python314\python.exe X:\projects\research-build\herdr-session-parking\parking.py apply --manifest X:\projects\research-build\herdr-session-parking\runtime\manifest.json
```

`prepare` saves current runtime settings and refuses working agents or drafts.
`apply` rechecks process creation time, executable, original session and task
completion before stopping anything. It records a receipt in
`runtime/last-audit.json`.

Each parked prompt includes the exact PowerShell recovery command, with the
original session UUID, permissions, model, effort and Fast settings. Enter
still resumes directly without submitting a message.

`HerdrSessionParking` is an event-driven login task. A working, blocked or
unknown-state Agent waits until it finishes. Waking a saved-and-exited session
above the line does not immediately park it again.
Moving the separator or reordering workspaces does not park unrelated agents.
Claude uses its current native session record and transcript, including after
`/clear` changes the UUID without changing the process command line. Its current
model, effort and permission mode are made explicit in the saved resume command.
An unfinished turn, composer text/attachment, background shell, unknown launch
option or missing runtime setting defers parking without changing the Agent.
OMP supports bare launches, explicit resume, in-process session switches and
`--plan-yolo`. The current reported history must have a valid UUID and the same
working directory as the pane. Known flags from OMP 18.14.0's help are preserved;
unknown flags, prompts and `--restore` remain rejected. Wake arguments explicitly
retain the current model and thinking level, including `auto`. A settled aborted
turn may park; drafts, tool-use turns and owned background jobs may not.
The model extension persists empty sessions through OMP's `ensureOnDisk()` API.
After a normal exit the empty file remains, but OMP 18.14.0 skips inactive empty
sessions in both `--continue` and its native restore picker. This was checked
with both a custom session directory and the default history directory.
Older loaded extensions without that capability refuse unsaved empty sessions
with a one-line reason, rather than stopping the process.
Project daemon brokers are shared and excluded from the killed process tree.
OMP's own client leases and idle shutdown own their lifetime.
Other harnesses remain interactive until a lossless adapter is available.
If restart preparation cannot preserve a session losslessly, the actual error
is recorded in the pending request before any process is stopped. Errors after
a saved-session stop remain recovery errors.

Legacy frozen-state journals live in `runtime/frozen/<terminal_id>.json`.
On reconnection the listener restores those processes and their original labels.
If still above the separator, they become ordinary pending parking requests;
drafts and questions remain available in the original TUI. Manual recovery for
one legacy frozen terminal is also available:

```powershell
C:\Python314\python.exe X:\projects\research-build\herdr-session-parking\parking.py thaw --state X:\projects\research-build\herdr-session-parking\runtime\frozen\<terminal_id>.json
```

A workspace gets a retention line when it first holds an Agent; the listener closes
that line again once the workspace has no Agents left, except `debug+dev` and
`Vikunja Task Queue`. Primary workspace discovery uses the `debug+dev` label, not
stored pane/terminal IDs. Duplicate single-pane separator rows converge; a failed
workspace operation is recorded without stopping other workspaces' layout.
The same listener orders tabs below each workspace's retention line in two bands.
Active Claude tabs come first, followed by Codex, OMP and other agents. Idle
agents follow those active groups, in the same harness order.
Within each active group the order is completed (green), waiting for a reply
(red/pink), then working (yellow). OMP provider variants only break status ties.
Equal keys keep their current order. Ordinary terminals follow the Agents.
Split tabs move as a unit, using the highest-priority Agent in that tab.

A resumed Agent above the line moves below when it becomes working, blocked or
done. Waking into idle without submitting input leaves it above the line.
An explicit upward drag still requests parking and takes precedence until it
completes or the user moves the tab back below the line.
Status changes are subscribed for every pane, so no drag or periodic polling is
needed to update the order.
A second divider follows the last tab of the last local workspace and separates
all local agents from the cloud machines displayed by the Herdr client. A local
workspace created from the phone remains on the local side of that line. Creating,
closing or reordering workspaces relocates only the divider; user workspaces and
their sessions keep their identity and order. New tabs and agent detection events
update this layout without changing focus or restarting agents.
`sidebar_layout` in `runtime/watcher-state.json` reports the divider, each
workspace's tab order and any promoted tabs.

Run the focused checks with
`node --test parking-policy.test.mjs movement-state.test.mjs retention-layout.test.mjs sidebar-layout.test.mjs`
and `C:\Python314\python.exe -m unittest -v test_agent_adapters test_parking_auto test_snapshot_native test_wake_launch test_restart_recovery`.

Verified on 2026-10-23: all three observed legacy freezes were released.
The completed Vikunja session displayed its parked prompt, resumed with Enter
using the same session and settings, and parked again without submitting a task.
The image-bearing draft remained in its original live composer. The `/new`
process lookup now recognizes the foreground process itself, and an old failed
stop journal no longer bypasses stopping a still-live session. See
`runtime/parking-repair-verification.json`.

Historical verification on 2026-10-21 (automatic freezing retired): real Herdr tab moves froze and resumed fixture workers
reported as `pi/idle` and `claude/blocked`, preserving their PIDs and original
states. An existing blocked, phone-started Codex session also froze in place.
Restarting only the listener preserved that session, its 12 frozen processes,
sleep label, journal, pane order and labels, with no CPU-time increase in those
processes. See `runtime/freeze-verification.json` and
`runtime/listener-reconnect-verification.json`.

Install/update the task from the intended Herdr instance:

```powershell
& X:\projects\research-build\herdr-session-parking\install.ps1
```

The task starts with PythonW and creates its Node child with `CREATE_NO_WINDOW`.
State, pending reasons and connection status are in `runtime/watcher-state.json`;
events are in `runtime/watcher.log`. Logs rotate at 4 MiB across five files
(20 MiB total). Repeated identical refusals are logged once and back off to
60 seconds; a target move or runtime-state change retries immediately.
The listener's subscription reconnect delay is capped at 500 ms. Other consumers
of the shared pipe client retain their existing default.
The Scheduled Task is registered in the
existing Port Dashboard job configuration, without inventing a listening port.
Its HTTP job-status endpoint timed out during verification; displayed dashboard
status was not verified. To stop only this
listener, stop the `HerdrSessionParking` task; parked conversations remain saved.

The parked sidebar entry uses Herdr's supported custom-agent reporting, with
an explicit sleep label and `parked_session_id` metadata. The native
`agent_session` field is restored when Codex resumes. The original PowerShell
pane shells remain open; the six Python waiters use about 153 MB combined.

Verified on 2026-10-13: all six original panes, labels, titles and conversation
files remained available; 96 dedicated processes exited. The waiters used
0.0% CPU in a five-second observation. One real conversation was resumed
without submitting a task and retained its UUID, model, effort, Fast and
permission settings. Other live agent identities were preserved.

Additional live validation: Codex and OMP both parked after crossing above the
separator and resumed the same conversation without sending a message. Codex
settings, other panes' process identities and original tab order passed.
All six recovery commands were found in real terminal output. Waking while
still above the separator did not immediately repark the conversation.
`runtime/live-move-verification.json` and `runtime/live-omp-verification.json`
contain the receipts. The listener task was stopped and restarted successfully,
with no orphaned listener after waiting for process exit.
The final five-second audit measured 0.0% CPU and 223.9 MB combined working set
for the six waiters, listener and windowless launcher; see
`runtime/current-audit.json`.

## OMP Model Reporting

The model extension observes `ctx.models.current()` every 500 ms and only reports
changed values. OMP 18.14.0's internal `model_changed` event does not reach extension
handlers. The observer is unref'd and replaced on extension reload, so it does not
keep OMP alive or accumulate timers. Failed metadata deliveries retry without
queuing overlapping reports; only a successful reply marks the value delivered.
Current model metadata, not next-execution
roles, drives the sidebar; the existing title synchronizer preserves manual names.

In OMP's TUI, `/switch provider/model:level` changes this session only. `/model`
opens the role selector and does not accept inline arguments. `/reload-plugins`
reports "Plugins reloaded" but does not reload already-loaded TypeScript extensions
in 18.14.0; those changes take effect when the OMP process next starts.

Additional checks:

```powershell
node --test omp-model-token.test.mjs watcher-support.test.mjs
C:\Python314\python.exe -m unittest -v test_parking_rpc
C:\Python314\python.exe verify_omp_runtime.py
C:\Python314\python.exe verify_omp_runtime.py --cold-restart
C:\Python314\python.exe verify_broker.py
C:\Python314\python.exe verify_restart.py --many --long-outage
C:\Python314\python.exe verify_restart.py --listener-first
```

The OMP probe loads a test-only input handler that consumes normal messages.
The restart probe uses harmless fixtures and a disposable named server; it never
restarts the production server or invokes the Codex updater.

## Acceptance on 2026-10-30

The listener was deployed by restarting only `HerdrSessionParking`. PID 2872
replaced PID 45928; `connected=true`, `last_error=null`, startup recovery finished,
and the production Herdr server processes retained their identities. `w8:pHB`
automatically parked with its current session, DeepSeek model and low thinking
level. The empty Vikunja queue has one persistent retention separator.

Focused checks passed: 53 Node project tests, 50 Python tests and seven tests for
the shared phone pipe client. The final extension also passed the failed-delivery
retry check. Four real OMP launch variants resumed their original empty sessions
with Enter, retaining model, thinking level and plan mode. The final model-only
probe measured 0.879 seconds for metadata and 1.907 seconds for the tab title,
preserved a manual tab name and recorded no conversation messages.
All four variants also passed after a cold restart of the isolated Herdr server.
`runtime/cold-omp-verification-20261030.json` combines the three completed cases
from the first run and the plan-only follow-up after correcting a metadata-read
race in the probe.
The native OMP broker also passed a two-client PID-lease fixture: it remained alive
after the first client stopped, then exited normally 1.232 seconds after the last
client stopped, without the probe killing it. Production shared broker PID 12448
survived `pHB` parking while another OMP client remained active in that project.
See `runtime/broker-test-74c8ba4b9d/result.json`.

Cold-restart timings use the server's raw `api server listening` timestamp:

| Scenario | Connection | Layout after connection | All parked waiters |
| --- | ---: | ---: | ---: |
| 600-second outage, 20 live + 20 ended journals | 0.131 s | 2.309 s | <=22.211 s |
| Abrupt shutdown, 20 live + 20 ended journals | 0.088 s | 1.296 s | 24.583 s |
| Listener started before server | 0.211 s | 0.436 s | Not applicable |

The corrected timing receipt supersedes the original 20-waiter result's CLI-based
timing fields. Graceful recovery uses a conservative timestamped upper bound;
abrupt recovery uses the last waiter's `parked_at`. Recovery concurrency is four.
See `runtime/restart-timing-corrected-20261030.json`,
`runtime/parking-test-4c5882a728/result.json`,
`runtime/omp-test-ced8d3de6d/result.json`,
`runtime/omp-test-af05245f5f/result.json` and
`runtime/listener-deployment-20261030.json`.

The initial acceptance snapshot was partial because `w8:pJN` retained its old
TypeScript extension after the one authorized `/reload-plugins`. The supplemental
brief closed that issue: do not reload, reopen or restart that pane, and do not
request permission. Its existing `agent_start` reporter can refresh metadata when
the user next submits a message. No further pJN action or readback is performed.

The first isolated probe mistakenly used `/model` with inline arguments and
  submitted a prompt. Its transcript contains six assistant entries and read-only
  tool calls. Reported costs are zero; actual quota use is unknown. Later probes
  use `/switch` and a test-only normal-input blocker. This incident did not involve
  a production pane.

`runtime/acceptance-20261030.json` retains the initial readbacks and incident
details. `runtime/acceptance-review-20261030.json` records the supplemental result.

## Supplemental Review on 2026-10-30

- Current-thinking parsing accepts the explicit-setting suffix, but still ignores
  next-execution rows. Real isolated OMP startup and `/switch` both showed
  `[推理: high] 当前`; neither showed the suffix on the current row. The suffix
  case is covered by a unit test, not claimed as an observed current-row format.
- `auto` is recognized only in the thinking segment of the status bar, not in
  model names or paths. The real probe ran under `auto-foo` and retained `high`.
- Conversation text such as `background task`, `running shell` and `2 shells`
  no longer blocks parking. Native shell children and this session's active
  `ps list` jobs still block it; failed inventory checks also refuse parking.
- Empty-history files remain after exit, but neither continuation nor the native
  restore picker selects them when inactive. No persistence change was needed.
- An explicitly marked aborted history fixture was written through OMP's native
  session API, parked and resumed with Enter in an isolated real OMP process.
  Its session, model and level matched; the two fixture messages remained the
  only messages, with no automatic continuation. This did not interrupt a paid
  model call. Unit tests also reject tool-use endings, user endings and drafts.
- An AST check confirms every direct subprocess call in `deploy_listener.py`,
  `deploy_verify.py`, `verify_broker.py`, `verify_omp_runtime.py` and the two
  restart/review probes specifies `CREATE_NO_WINDOW` at creation. The four
  requested scripts needed no flag repair. No physical screen recording was made.

All requested suites passed: 53 Node tests and 54 Python tests, including the new
regressions and windowless-process check. The isolated restart rerun passed:

| Scenario | Connection | Layout after connection | All parked waiters |
| --- | ---: | ---: | ---: |
| Graceful restart, 4 live + 20 ended journals | 0.669 s | 0.538 s | 7.385 s |
| Abrupt restart, 4 live + 20 ended journals | 0.237 s | 0.644 s | 6.863 s |

Listener-only restart in the isolated test retained its waiter; Enter used the
exact saved arguments without submitting a message. The earlier 20-live-journal
and ten-minute-outage evidence above remains applicable.

Reproduce the additional checks with:

```powershell
C:\Python314\python.exe -m unittest -v test_agent_adapters test_hidden_processes
C:\Python314\python.exe verify_omp_review.py --baseline
C:\Python314\python.exe verify_omp_review.py --default-history
```

The production listener was not changed or restarted for this review; Python
adapters load on each parking attempt. The final read-only check requires
`connected=true`, an empty `last_error`, and `w8:pHB` still `parked-omp`.
The updater checkout and production Herdr server were not changed.

`verify_final.py` names the evidence directories and writes
`runtime/evidence-index-20261030.json`. `cleanup_verification.ps1` previews or,
with `-Execute`, removes today's unreferenced test directories, `.pytest_cache`
and the verified disposable default-history probe sessions. It leaves older
runtime directories untouched and refuses linked paths or active test processes.

## 2026-11-12 休眠页鼠标乱码

- 现象：唤醒 Claude 时输入行带着一长串 `^[[<35;1;33M…`，按 Enter 就被当成第一句话发出去。
- 原因：原来的 TUI 开着鼠标上报，休眠页没关；`clean_waiter_input` 只滤焦点/尺寸报告。
- 修复：`console_line_mode` 额外关闭 1000/1002/1003/1005/1006/1015 鼠标模式；`clean_waiter_input` 过滤所有 CSI/SS3/X10 控制序列（含 `^[` 可见形式），只保留真正打的字。测试见 `test_waiter_keyboard.py`。

# Herdr Session Parking

English | [简体中文](README.zh-CN.md)

Every open Claude Code or Codex session keeps processes running, even when it has been finished for hours. Closing it means losing its place. This adds a third option to [Herdr](https://github.com/herdrdev/herdr) on Windows: **park it**.

Each workspace gets a separator line in the sidebar.

- **Drag a session above the line** and it is parked: its conversation, title, model, effort and permission settings are saved, then the process exits.
- **Press Enter in the parked tab**, or drag it back below the line, and the same conversation opens again. No message is sent. Text typed at the prompt becomes the next message.
- Parked sessions survive closing Herdr or restarting Windows.

## AGY turn status

The listener watches the active conversation databases for submissions and pending steps. Both questions and command approvals can wait for input while AGY still reports a running process. The `herdr-agy-turn` group in `~/.gemini/config/hooks.json` runs `agy_event.py` with `ask` and `answer` around `ask_question`, and `stop` on turn end. The local inbox stores only identifiers, timestamps, event type and an error flag. Each Herdr server has its own inbox.

`custom:agy-turn` keeps the last confirmed state so delayed terminal redraws cannot clear an unread reply. A background reply stays green until viewed. Child work can still keep the running indicator yellow. The listener rechecks every three seconds, allows 12 seconds for a reply without a Stop event to settle, and falls back to terminal detection when session data is unavailable. Errors and cancelled commands do not produce a successful completion.

## Ready sessions

HerdrSessionParking keeps an agy, a Codex and a Claude session ready in the Waiting group of the first local `debug+dev` workspace. Manually created and reset blank sessions count too. Typing a draft or starting work moves that session out. The watcher starts one replacement only when no blank of that kind remains for at least 1.5 seconds. It keeps existing blanks visible and waits for pending starts and transient redraws. It never clears drafts or closes spare tabs. The watcher combines events for 350 ms and checks editors about every three seconds when idle. Automatic display names drop the `ready` prefix while preserving manual titles and legacy script identifiers.

This machine-specific setup starts fully privileged interactive agents in `X:\projects\debug+dev`. Review `commands` in `waiting-room.mjs` before installation. It verifies the shell directory, process arguments and empty editor, and sends no prompts. The `waiting` section in `runtime/watcher-state.json` lists slots and pending starts. Isolated runs with `HERDR_PARKING_RUNTIME` skip this feature.

## When it refuses

It waits, and changes nothing, if the agent is still working, is waiting for your answer, has an unsent draft or a running background shell, or was started with options it does not know. The position is checked again right before the process is stopped, so dragging it back in time cancels the parking.

Supported: Claude Code, Codex and OMP.

## Install

Windows, Node.js, Python 3 and a running Herdr. Run it inside Herdr, because it reads the connection from the environment:

```powershell
.\install.ps1
```

This registers a hidden logon task that listens to Herdr events and checks for drafts. **It was written for one PC**. `install.ps1` contains my Python path and registers the task with a dashboard of mine. Change those lines before running it.

```bash
node --test            # unit tests
python verify_restart.py   # restart test in a separate, throwaway Herdr server
```

The design, recovery behavior and test evidence are in [docs/operations.md](docs/operations.md).

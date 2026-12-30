# Herdr 会话休眠

[English](README.md) | 简体中文

开着的 Claude Code、Codex 会话就算早就做完了，进程也一直占着；直接关掉又会丢掉位置。这个工具给 Windows 上的 [Herdr](https://github.com/herdrdev/herdr) 加了第三种选择：**让它休眠**。

每个工作区的侧边栏里会多一条分隔线。

- **把会话拖到线上面**就休眠：先存好对话、标题、模型、思考档位和权限，再退出进程。
- **在休眠的标签里按 Enter**，或者拖回线下面，就会打开原来那个对话，不会替你发消息。在提示处打的字会成为下一条消息。
- 关掉 Herdr、重启 Windows 之后，休眠的会话还在。

## AGY 的状态点

监听器从 AGY 会话记录识别开工、等待选择和命令审批。`~/.gemini/config/hooks.json` 里的 `herdr-agy-turn` 还会在提问、作答和结束时调用 `agy_event.py`。各个 Herdr 服务端分开收事件，只暂存编号、时间、事件类型和错误标记，不存对话、答案或命令正文。

会话在后台完成后显示实心绿点，打开后恢复空心。还有子任务在跑时，运行指示仍可保持黄色。取消命令和报错不会触发成功提醒。监听器每约 3 秒复查一次，没收到结束事件的回复会等 12 秒，避免把工具调用前的短暂停顿算作完成。读不到会话状态时保留终端文字识别。

## 等待中

本机首个 `debug+dev` 工作区的「等待中」为 agy、Codex 和 Claude 各留一个空位。手动新建或重置的空白会话也会显示。写草稿或开工后，该会话移出等待区。只有同类空位用完至少 1.5 秒，后台才补一个。正在启动或短暂刷新时会等一等。程序不自动关页、不发任务、不改输入，也不切换焦点。自动显示名去掉 `ready` 前缀，保留手工改名与旧会话定位名。

此机器的配置会在 `X:\projects\debug+dev` 中使用以下免审批命令。使用前请核对目录及权限风险。

```text
agy --dangerously-skip-permissions
codex --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust
claude --permission-mode bypassPermissions
```

监听器合并 350 毫秒内的事件，空闲时约每 3 秒检查一次输入框。`runtime/watcher-state.json` 的 `waiting` 记录当前空位和启动情况，不保存输入框文字。设置 `HERDR_PARKING_RUNTIME` 的隔离环境不自动开启会话。

## 什么时候它不动手

Agent 还在干活、在等你回答、输入框有没发的草稿、有后台命令在跑，或者启动参数它不认识时，它会等着，什么都不改。真正停进程前会再核对一次位置，及时拖回去就取消。

支持 Claude Code、Codex 和 OMP。

## 安装

需要 Windows、Node.js、Python 3 和正在运行的 Herdr。要在 Herdr 里面运行，因为它从环境变量读连接地址：

```powershell
.\install.ps1
```

它会注册一个无窗口的登录任务。**这是给我自己一台电脑写的**，`install.ps1` 里有我的 Python 路径，还会登记到我自己的一个面板，运行前先改掉这几行。

设计、恢复过程和测试证据见 [docs/operations.md](docs/operations.md)（英文）。

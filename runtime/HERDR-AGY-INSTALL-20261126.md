# Herdr agy 候选版：待确认的安装与回退

候选版 `0.9.3-local-agy-db-20261126` 已构建。候选 exe、ConPTY 依赖和三种圆点实测在 `agy-candidate-050674d5/`；exe SHA-256 为 `3f3c078797119d8f2027157a908a135f56091be26dc59c1e22f2124af8e6bad3`。

## 安装影响

- `F:\soft\Herdr\bin` 当前指向 `F:\soft\Herdr\packages\standalone\releases\0.9.3-local-fold-children-20261124-r2`。获确认后，把候选文件放进独立发行目录，先核对哈希、原 junction 的目标和现有 server/client 的角色。以 `bin.before-agy-db-20261126` 保存原 junction；新 junction 校验后再改名为 `bin`。保留旧发行目录。
- 现有客户端必须断开并以候选版重新连接才会显示新圆点。只针对已核对身份的 Herdr 界面客户端；不要重启 server，不杀 Agent，不关闭其它窗口。比对服务端和现有 Agent 的 PID、创建时间和窗格身份。旧版 server 与候选客户端的握手已隔离验证。
- 回退：将 `bin` 换回 `bin.before-agy-db-20261126`，让客户端重新连接；仍保留本来就在运行的 server 和 Agent。安装或回退中如不能区分客户端和 server，停止操作。

## 其它生产生效条件

- `HerdrSessionParking` 生产实例 PID 33272。任务的 `IgnoreNew` 会让 `/run` 保留原进程；本次 `/run` 没有加载新 `watcher.mjs`。任务书只允许 `/run`，不能 `/end`。因此新客户端可以先安装，但新标记要等新的 watcher 实际连上才会持续生成。
- `agy.toml` 保留权限、问题和信任规则及数据库不可读时的转圈/活命令回退。新版客户端在数据库可读时忽略屏幕忙态；生产配置目前保留。候选配置移除了 `background_tasks_working` 的计数匹配，因为状态栏可能在命令结束后留下旧数字；没有写入生产配置。
- Gal 新 DLL 先与现版分开保留，换装前确认 `GalMuteElevated` 当前进程及游戏是否活动。TaskQuay 生产从 `dist` 运行，工作树有别的改动，只允许核对并部署本任务两个模块，不能全量覆盖。两端最终要用同一个父闲子忙的测试样本核对。

## 验收记录

- `agy-candidate-f3afe6c6/result.json`：数据库忙黄点、数据库闲绿圈、阻塞红点；Codex、agy、OMP 三种发起身份都写入父标记。
- `omp-test-2ce800b90d/result.json` 和 `watcher.log`：OMP 跨线上下、自动休眠和唤醒、原会话和设置、无消息提交。
- `agy-drag-3a49b6df/result.json`：真实 agy 自动跨线休眠和唤醒；`agy-drag-536f307b/result.json`、`omp-test-2cee2b18aa/result.json`：移动父标签后，真实 agy 或 OMP 子会话跟随休眠。
- `registry-test-af57ffdf9a/`：隔离重启，两个 agy 启动记录、一个父子关系和损坏文件恢复。
- 真实 agy 时间线在 `agy-timeline-20261126.log`、`agy-reporter-20261126.log` 和 `agy-wait-20261126.log`。后者记录等待序号 22→32，最终回复落库后约 13 秒转为空闲。

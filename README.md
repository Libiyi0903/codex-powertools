# Codex Powertools

在 Windows 版 Codex 输入框旁查看**上下文、生成速度和剩余额度**，打开项目目录或切换 Git 分支。点击侧栏的 **Powertools**，查看周期用量和额度重置预告。

[安装与启动](#安装与启动) · [功能图解](#功能图解) · [日常操作](#日常操作) · [更新与移除](#更新与移除) · [常见问题](#常见问题)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/overview-dark.svg">
  <img src="src/resource/readme/overview.svg" alt="输入框上方是 atlas 项目和 main 分支，批准按钮右侧依次显示上下文已用 54%、生成速度 48.0 tok/s 和剩余额度 88% / 74%">
</picture>

**免安装预览**　下载 [输入框工具栏](src/resource/previews/composer-panel.html) 或 [周期概览与重置雷达](src/resource/previews/usage-overview-and-reset-radar.html) 的 HTML 文件，用浏览器打开。预览和图解均使用模拟数据。

## 安装与启动

手动安装和 AI 安装任选一种。请把项目放在可信、可长期保留的目录，启动和更新都需要用到它。

### 1、手动安装

**准备环境**　在 Windows 上安装 Microsoft Store 版 Codex（`OpenAI.Codex`），从 ChatGPT 原图标登录并确认能进入 Codex 对话。安装 [Node.js 24 或更高版本](https://nodejs.org/)（含 npm）和 [Git for Windows](https://gitforwindows.org/)。

**检查版本**　打开准备存放项目的文件夹，在地址栏输入 `powershell` 并回车。以下三条命令都应显示版本号。

```powershell
node --version
npm.cmd --version
git --version
```

**下载并发布**　逐行执行，遇到报错先停下。已有仓库请直接按[更新与移除](#更新与移除)操作。

```powershell
git clone https://github.com/Libiyi0903/codex-powertools.git
Set-Location .\codex-powertools
npm.cmd ci --ignore-scripts
npm.cmd run update
```

看到「本地版本 … 已发布」表示类型检查和测试已通过，插件已生成到 `.runtime`。接下来还需连接客户端。

**启动插件**　打开项目中的 `scripts\launchers` 文件夹，任选一种启动方式。

- **手动启动**　等任务结束、保存草稿，从系统托盘完全退出 ChatGPT，再双击 `Start-DesktopPlugin.cmd`。以后需要插件时也这样启动。
- **跟随原图标启动**　双击一次 `Enable-DesktopAutoFollow.cmd`，添加当前用户的登录项。已有窗口会保留。等任务结束、保存草稿并从托盘完全退出后，点击原来的 ChatGPT 图标。

> [!WARNING]
> 开启自动挂载后，助手会等待新窗口连续响应，再检查插件连接。需要挂载时，客户端会**正常退出并重开一次**。如果 Windows 首次关闭失败，助手只在启动初期、进程身份未变且期间没有用户输入时再尝试一次正常退出。不会强制关闭。请等窗口稳定后再输入。

**验证连接**　双击 `Get-DesktopPluginStatus.cmd`，确认显示「已连接，私有管道运行中」。再打开一条已有记录的本地 Codex 对话，检查输入框旁的指标栏。

### 2、AI 安装

把下面的提示词发给能在本机执行 PowerShell 命令的 AI。

```text
请帮我在 Windows 上安装 Codex Powertools。
仓库是 https://github.com/Libiyi0903/codex-powertools.git

1. 检查 Microsoft Store 版 Codex（OpenAI.Codex）、Node.js 24+、npm 和 Git。缺少依赖时告诉我如何补齐。
2. 克隆到 $HOME\codex-powertools。如果目标目录已存在，仅在确认是上述仓库、位于 main 分支且工作区干净时执行 git pull --ff-only，否则停止并说明原因。
3. 在项目根目录依次执行 npm.cmd ci --ignore-scripts 和 npm.cmd run update。任一步失败就停止，说明原因和解决方法。
4. 发布成功后运行 npm.cmd run status。仅在客户端已完全退出时运行 npm.cmd run start 并复查状态。不要关闭或重启已有窗口，不要添加登录项。
5. 告诉我安装路径、发布结果和实际连接状态。若尚未连接，给出手动启动和验证步骤。
```

## 功能图解

### 1、上下文与生成速度

**上下文圆环**按当前对话最近一次请求的总 Token 数（含输入和输出）除以窗口上限计算，和客户端的背景信息窗口一样取整。点击圆环可查看更精确的占比、输入分类估算和本步输出。缓存命中率只按输入量计算。编辑或回退对话后，插件会跟随本地索引切换记录，等新记录可用后再显示读数。

点击**速度表**查看会话累计 Token 和近期回复片段的估算速度。悬停在曲线上可查看单个片段的读数。

编辑或回退对话后，速度、轮次、响应和工具统计会计入当前版本保留的历史，排除已撤回的部分。累计 Token 和缓存命中率取当前版本的累计用量，不重复叠加历史快照。若无法核实继承范围，详情会提示统计不完整。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/context-dark.svg">
    <img src="src/resource/readme/context.svg" alt="上下文窗口已用 53.7%，显示消息、系统提示、本步输出等分类占比，最近一次输入有 88% 命中缓存" width="304" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/speed-dark.svg">
    <img src="src/resource/readme/speed.svg" alt="会话统计面板，最近速度约 48 tok/s，近 14 段的加权均速约 43.9 tok/s" width="304" align="top">
  </picture>
</p>

### 2、账号额度与每日预算

双环数字 `88% / 74%` 分别表示 **5 小时剩余 88%**、**本周剩余 74%**。只有周额度时显示单环。点击可查看重置倒计时、每日预算和预计可用时长。后两项是本地估算。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/quota-dark.svg">
    <img src="src/resource/readme/quota.svg" alt="5 小时剩余 88%，本周剩余 74%，消耗超前 15 个百分点，后续预算每天 12%，预计可撑 2.1 天" width="304" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/low-dark.svg">
    <img src="src/resource/readme/low.svg" alt="低额度提醒，5 小时剩余 0%，本周剩余 9%，两项都标红" width="304" align="top">
  </picture>
</p>

### 3、周期概览

点击侧栏「更多」下方的 **Powertools**，查看本轮周限额内的请求数、Token、用量热力图和模型运行情况。无法确认重置时间时，可切换到「近 7 日（含今天）」。参考费用按[标准 API 费率](https://developers.openai.com/api/docs/pricing)估算，实际扣费以账单为准。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/usage-overview-dark.png">
  <img src="src/resource/readme/usage-overview.png" alt="周期概览示例，本轮周限额内记录了 306 次请求、896.6 万 Token 和 34.92 美元参考费用，下方是用量热力图和模型健康时间线">
</picture>

### 4、重置雷达

点击概览右上角的「重置雷达」，查看公开预告、历史记录和公告。**预告到点不代表个人额度已重置。** 在「我的账号」中点击「核验账号」可查看额度和可用重置卡，插件不会用卡或执行重置。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/reset-radar-dark.png">
  <img src="src/resource/readme/reset-radar.png" alt="重置雷达示例，顶部显示预告倒计时，历史日历用绿色标记自动重置、黄色标记发放重置卡，底部显示账号额度和 1 张可用重置卡">
</picture>

### 5、工作目录与 Git 分支

点击输入框上方的**文件夹名**打开项目目录。点击**分支名**选择本地分支，核对仓库和切换方向后确认。切换会更新工作区文件，需先结束任务、处理本地改动，并确认目标分支未被其他工作树占用。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/branches-dark.svg">
    <img src="src/resource/readme/branches.svg" alt="本地分支列表，当前为 main，docs/quickstart 被另一工作树占用" width="354" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/confirm-dark.svg">
    <img src="src/resource/readme/confirm.svg" alt="确认切换分支，核对 atlas 仓库从 main 切换到 feature/search" width="354" align="top">
  </picture>
</p>

<details>
<summary>新会话和窄窗口示例</summary>

新会话可能只显示额度。窗口变窄时，数字会收起，仍可点击图标查看详情。

![新会话的批准与模型选择按钮之间显示单周额度 57%](src/resource/readme/draft.svg)

![窄窗口深色布局，底栏依次保留上下文、速度和额度图标](src/resource/readme/small-dark.svg)

</details>

## 日常操作

以下文件都在 [`scripts/launchers/`](scripts/launchers/)，双击即可运行。

### 1、检查与修复连接

- `Get-DesktopPluginStatus.cmd` 查看连接、插件版本和自动挂载状态。
- `Repair-DesktopConnection.cmd` 修复普通启动的窗口。先结束任务并保存草稿，确认后客户端会退出并重开。

### 2、暂停、恢复与停止

- `Pause-DesktopPlugin.cmd` 暂时隐藏插件，保留连接。用 `Resume-DesktopPlugin.cmd` 恢复。
- `Stop-DesktopPlugin.cmd` 断开连接，保留客户端。重新连接需要完全退出后再启动。

### 3、管理自动挂载

用 `Enable-DesktopAutoFollow.cmd` 开启，或用 `Disable-DesktopAutoFollow.cmd` 关闭。两者均保留当前窗口和 ChatGPT 原有的自启设置。

Windows 更新客户端后，如果重启参数只有 `--codex-update-attempt=<UUID v4>`，助手会按普通启动检查连接。重开时不会重复传递更新标记。带有其他参数的更新启动仍会保留原窗口。

## 更新与移除

### 1、更新到最新版

在项目根目录打开 PowerShell，逐行执行。拉取失败时先处理 Git 提示。

```powershell
git pull --ff-only
npm.cmd ci --ignore-scripts
npm.cmd run update
```

只有 `git pull` 会下载仓库更新。`npm.cmd run update` 和双击 `scripts\launchers\Publish-LocalUpdate.cmd` 都只发布本地代码。用 `npm.cmd run status` 核对运行中的插件版本。

当前版本只加载分目录发布的插件，升级时请务必执行上面的本地发布命令。已连接的旧宿主会继续使用原运行目录，下次正常启动时会自动切换到 `.runtime/desktop-host`。日常启动请使用 `Start-DesktopPlugin.cmd`，旧调试端口启动器已移除。

从旧版升级时，如果已开启自动挂载，请在下次登录 Windows 前双击一次 [`Enable-DesktopAutoFollow.cmd`](scripts/launchers/Enable-DesktopAutoFollow.cmd)，更新登录项的脚本路径。自建的旧快捷方式请改指向 [`scripts/launchers/`](scripts/launchers/) 下的同用途脚本。启动器或宿主有改动时，等任务结束并保存草稿，从托盘完全退出后再启动。

### 2、管理本地热更新

后台监听和前台 `npm.cmd run watch` **仅在当前工作树的本地 `biyi` 分支自动热更新**。监听范围包括 `src` 下的插件源码、前端样式和模板，包含未提交的修改。检查通过后自动切换，失败时保留原版本。

切到 `dev`、`main`、其他分支或分离 HEAD 时，监听暂停，客户端保留已接收的版本。无法确认分支时也会暂停。冷启动和运行中都不会加载尚未接收的自动版本。切回 `biyi` 后自动恢复。任何分支都可以运行 `npm.cmd run update` 或双击 `scripts\launchers\Publish-LocalUpdate.cmd` 手动检查并发布。

升级后，旧版已接收的版本仍可启动。旧版待接收的发布无法辨别来源，按自动版本处理。若启动时没有可用版本，请手动发布一次。已运行的旧宿主看不到新版监听产生的自动候选，仍能接收手动发布。新宿主的分支检查在下次正常启动后生效。

后台状态中的 `enabled` 表示监听开关，`branchAllowed` 表示当前工作树是否允许自动发布。`branch-paused` 表示因分支限制暂停，`check-failed` 表示类型检查或测试失败，`watch-error` 表示监听或发布过程出错。心跳文件短暂被占用时会重试，期间可能仍显示上次状态。`npm.cmd run watch:on` 只重新加载监听脚本，不替换运行中的宿主。

| 查看监听状态 | 关闭监听 | 恢复监听 |
| --- | --- | --- |
| `npm.cmd run watch:status` | `npm.cmd run watch:off` | `npm.cmd run watch:on` |

### 3、移动或卸载

1. 如已开启自动挂载，双击 `scripts\launchers\Disable-DesktopAutoFollow.cmd` 移除登录项。
2. 在项目根目录运行 `npm.cmd run watch:off`。若另有前台监听，按 Ctrl+C 停止。已连接时双击 `scripts\launchers\Stop-DesktopPlugin.cmd` 断开连接。
3. **移动**后在新目录运行 `npm.cmd run watch:on` 恢复监听，按需重新开启自动挂载。**卸载**前先备份自己的改动，再删除项目文件夹。

## 常见问题

### 1、启动或连接失败怎么办？

- **无法核对启动别名或本地发布**　确认当前用户安装了商店版客户端，检查 `chatgpt-desktop.exe` 启动别名和 Node.js 版本，再运行 `npm.cmd run update`。
- **提示普通启动或通知打开了新实例**　等任务结束、保存草稿，从托盘完全退出所有 ChatGPT 实例，再按所选方式启动。只关窗口可能仍有后台进程。

### 2、已连接，为什么看不到指标？

- **只有额度**　打开已有本地记录的对话，或等首轮回复完成。匹配到会话和用量记录后才会显示对应指标。
- **没有图标**　切回有输入框的 Codex 对话，收起菜单并加宽窗口。若插件已暂停，按[日常操作](#日常操作)恢复。

### 3、哪些数据会联网？

- **本机统计**　插件通过私有管道连接客户端，在本机读取会话记录，不上传对话正文。周期概览只统计能确认属于当前工作空间和成员的记录。
- **账号额度**　优先使用客户端读数，必要时向官方服务查询。
- **公开预告**　默认从 [Codex Resets](https://codex-resets.com/) 同步，异常时使用 [Reset Beacon](https://resetbeacon.com/)。第三方请求不含账号、会话或额度信息。

### 4、如何排查更新失败？

运行 `npm.cmd run check` 查看类型检查和测试错误。运行 `npm.cmd run status` 查看 `update` 字段，`updated` 表示已切换，`kept` 表示保留原版，`rolled-back` 表示已回退，`incomplete` 表示发布文件不完整。更多命令见 [package.json](package.json)。

## 致谢

- 感谢 WhiteBr1ck 和 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 的贡献者。输入框的上下文圆环、速度表和配色规则改编自该项目的[原始实现](https://github.com/WhiteBr1ck/agy-powertools/blob/74a9856010c0d826a5d5f77bfba29b2582c54fb4/lib/native-ui.js#L8151-L8204)，周期概览也参考了它的用量统计方式。
- 感谢 [Codex Resets](https://codex-resets.com/) 提供公开的额度重置预告和历史记录，供重置雷达展示。

## 许可证

Codex Powertools 采用 [MIT 许可证](LICENSE)。改编部分保留原作者的版权声明。

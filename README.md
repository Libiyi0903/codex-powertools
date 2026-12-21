# Codex Powertools

在 Windows 版 Codex 输入框旁查看**上下文、生成速度和剩余额度**，打开项目目录或切换 Git 分支。从侧栏进入 Powertools，查看[周期用量和重置预告](#powertools-周期概览与重置雷达)。

[安装与启动](#安装与启动) · [功能图解](#功能图解) · [日常操作](#日常操作) · [更新与移除](#更新与移除) · [常见问题](#常见问题)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/overview-dark.svg">
  <img src="src/resource/readme/overview.svg" alt="输入框上方是 atlas 项目和 main 分支，批准按钮右侧依次显示上下文已用 53.5%、生成速度 48.0 tok/s 和剩余额度 88% / 74%">
</picture>

**免安装体验**　下载 [离线预览文件](src/resource/previews/composer-panel.html) 并用浏览器打开，或在克隆后双击 `src\resource\previews\composer-panel.html`。点击功能名称查看详情，用顶部菜单试用新会话、低额度和分支切换。预览和 SVG 图解均使用模拟数据，不读取账号或操作本机仓库。

## 安装与启动

### 1. 准备环境

- 在 **Windows** 上安装 Microsoft Store 版 Codex，确认能从原图标打开 ChatGPT 并进入 Codex 对话。
- 安装 [Node.js](https://nodejs.org/) **24 或更高版本**和 [Git for Windows](https://gitforwindows.org/)。安装后重新打开 PowerShell。
- 在 PowerShell 中依次执行 `node --version`、`npm.cmd --version` 和 `git --version`。三条命令都应显示版本号。

### 2. 克隆仓库并安装依赖

在文件资源管理器中打开准备存放项目的文件夹，在地址栏输入 `powershell` 并按 Enter。逐行执行以下命令，任一步报错时先解决该错误。

```powershell
git clone https://github.com/Libiyi0903/codex-powertools.git
Set-Location .\codex-powertools
npm.cmd ci --ignore-scripts
npm.cmd run update
```

已经克隆过仓库时，直接在含有 `package.json` 的项目根目录执行最后两行。首次运行 `update` 会检查类型、运行测试，并在项目的 `.runtime` 目录生成插件。看到 **“本地版本 … 已发布”** 后再启动。

### 3. 设置一次，以后点原图标

1. 首次使用时，在项目目录找到并双击 **`scripts/launchers/Enable-DesktopAutoFollow.cmd`** 启用自动挂载。已经启用的电脑可以跳过。助手只添加自己的登录项，保留 ChatGPT 的原图标和原厂自启设置。
2. 启用前已经打开的窗口会保留。等任务结束、保存草稿后，从系统托盘完全退出 ChatGPT 一次。只关窗口可能仍有后台进程。
3. 以后直接点**任务栏、开始菜单或 Windows 搜索里的 ChatGPT**。也可以点击 ChatGPT 的 Windows 通知。客户端已连接时，由它处理通知并打开对应会话。

> [!WARNING]
> 如果新开的客户端缺少插件连接，助手会在 2.5 秒后复查，符合条件时会**无需确认退出并重开一次**。请等窗口稳定后再输入，以免丢失草稿。

### 4. 确认连接

打开一条已有的本地 Codex 对话，检查输入框附近的统计栏。新会话可能只显示额度。需要排查时，双击 `scripts/launchers/Get-DesktopPluginStatus.cmd` 查看是否显示“已连接，私有管道运行中”。如果希望完全手动启动，可以跳过自动挂载设置，在客户端完全退出后使用 `scripts/launchers/Start-DesktopPlugin.cmd`。

## 功能图解

在上图的输入框底部，从**批准**按钮往右依次是上下文、速度和额度。三个指标等距排列，右侧为模型选择和发送按钮留出空间。点击任一指标即可查看详情。

### 上下文用量与生成速度

- **点击圆环 `53.5%`**，查看最近一次请求的输入占用了多少上下文。列表只显示一级分类，按当前会话已有记录估算，不额外查询明细。“消息”包含对话、工具调用和工具结果，“插件”只统计能识别的插件提供的技能说明。图中 `138K / 258K` 表示已用约 13.8 万 Token，窗口上限约 25.8 万。将鼠标悬停在数字上可查看完整读数，百分比始终按原值计算。
- **查看两条色带**　上方按整个窗口展示估算分类和剩余空间，鼠标移到分类行会突出对应色块。下方按本次输入展示缓存复用和新增输入。缓存已经计入输入，本次生成的输出不计入这次输入。展开“统计口径”，可分别悬停在“已用 / 上限”和“输入 / 输出”的四个数字上，查看 K、M 缩写对应的完整 Token 数。
- **点击绿色速度表 `48.0 tok/s`**，查看完成轮次、本地步数、记录模型、累计 Token 和生成速度。累计 Token 与上下文窗口使用相同的 K、M 缩写，悬停在 `1.16M` 上可查看完整的 `1,159,294 Token`。鼠标移到曲线上，或聚焦后按 ← / →，可查看最近 14 个有效回复片段的速度、缓存命中率、片段输出和所属轮次的首 Token 延迟。Home / End 跳到图中最早或最新的片段。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/context-dark.svg">
    <img src="src/resource/readme/context.svg" alt="上下文窗口已用 53.5%，显示消息、系统提示、插件等分类占比，最近一次输入有 88% 命中缓存" width="304" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/speed-dark.svg">
    <img src="src/resource/readme/speed.svg" alt="会话统计面板，最近速度约 48 tok/s，近 14 段的加权均速约 43.9 tok/s" width="304" align="top">
  </picture>
</p>

按 Esc、再次点击图标或点击浮窗外部都可以关闭详情。

**如何读图**　蓝线是回复片段的估算速度，虚线是图中片段的加权均速。会话平均和近期均值均用各自的输出 Token 总数除以片段总时长。绿线是同轮后续用量记录中的缓存输入占比，缺值时断开。多段回复可能共用一次用量记录。图下的累计缓存命中率按整个会话的缓存输入与总输入计算。

**统计口径**　完成轮次只计已完成任务。本地步数按已完成条目的类型和 ID 去重，包括用户消息、回复、工具和压缩等。响应数和工具调用分别按响应 ID 和调用 ID 去重。命令用时只合并有起止时间的命令区间，并行部分计一次。首 Token 延迟只对有记录的已完成轮次求平均。

展开浮窗底部的“统计口径”，可分别将鼠标悬停在累计输入、输出和缓存输入的 K、M 缩写上，查看完整的 Token 数。这里也显示模型来源、最近完成一轮的首字等待和首 Token 延迟。**首字等待**从记录用户消息算到首段回复开始。模型名取自本地用量记录或轮次配置，无法据此确认实际路由。完整模型用时、流式状态和 API 参考费用缺少可靠来源，均显示为 `—`。

### 账号额度、每日预算与预计可用时长

如果账号只返回周额度，底栏显示单环和 **`57%`** 这样的剩余百分比。悬停可查看周期，点击可查看重置时间。

同时有两档时，**`88% / 74%`** 的外环和左侧数字表示 **5 小时剩余 88%**，内环和右侧数字表示 **本周剩余 74%**。即使 5 小时额度已经用完，也会保留外圈并显示 **`0% / 74%`**，直到该周期到期。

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

- **看余量和重置时间**　底栏的圆环和数字按各自的余量着色。剩余至少 50% 时为绿色，低于 50% 时为橙色，低于 20% 时变红。点开可查看每档的本地重置时间和倒计时。
- **看本周进度**　周额度条的竖线标出匀速消耗时应剩的比例。图中距重置还有 6 天 6 小时，按匀速应剩 89.3%，实际剩 74%，消耗超前约 15 个百分点。悬停可看更精确的差值。
- **看每日预算**　把剩余的 74% 均分到接下来的 6.25 天，每天可安排约 12% 的周额度。悬停在预算上可看更精确的估算值，如 11.84%/天。距重置不足 24 小时直接显示可用余量。
- **看预计时长**　图中前 18 小时已经用去 26%，照此速度，剩下的 74% 预计可撑 2.1 天。悬停在时长上可看本周平均消耗，约 34.67%/天，含空闲时间。预计不足一天时按小时或分钟显示。如果 5 小时额度先用完，周额度有余量也不代表当前可用。
- **手动刷新**　点击右上角“刷新额度”重新查询。刷新期间保留同一账号未到期的读数。收起侧栏时，若已校准的圆环仍在页面中，会标明沿用的上次圆环读数。即使两名用户属于同一工作区，切换时也会清空旧值和预测，核验新用户后再显示。

**“本地估算”怎么读**　预算和时长均由已有读数推算，不增加查询，也不代表官方每日限额。周期前 6 小时先观察节奏，已用不足 2% 时暂不预测可用时长。如果只看到客户端圆环取整后的 98%，也会等读数更明确再预测。缺少有效的周重置时间时只显示已有读数。

### Powertools 周期概览与重置雷达

在侧栏「更多」下方点击 **Powertools**，在主栏打开独立页面。拖动分隔条或操作右栏时，当前标签和滚动位置会保留。再次点击入口、在主栏按 Esc 或从侧栏选择会话即可离开。

以下截图和[离线交互预览](src/resource/previews/usage-overview-and-reset-radar.html)均使用模拟数据。在预览左下角可以切换场景和主题，点击来源链接才会打开外部网页。

#### 周期概览

**概览默认显示本轮周限额内用量。** 统计从下次周限额重置前 7 天开始，截止到本机统计更新时间。无法核验周限额窗口时，用量显示为「—」，可手动切换到「近 7 日（含今天）」。页面打开期间暂停跟踪聊天底栏的会话 ID、上下文、生成速度和 Git 信息，切回聊天后恢复。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/usage-overview-dark.png">
  <img src="src/resource/readme/usage-overview.png" alt="周期概览示例，本轮周限额内记录了 306 次请求、896.6 万 Token 和 34.92 美元参考费用，下方是用量热力图和模型健康时间线">
</picture>

- **请求次数**　按有用量明细的响应 ID 去重，含子线程、上下文压缩和回退前的记录。已识别的自动审核单列。没有用量记录的尝试或重试无法计入。
- **标准 API 参考费用**　每条响应分别计算普通输入、缓存读取和输出，按[公开标准费率](https://developers.openai.com/api/docs/pricing)估算。卡片标注定价覆盖数量。未知费率不填零，实际扣费以账单为准。
- **用量热力图**　所选周期均分为 371 格，按 53 列 × 7 行排列。时间从左上角开始，先向下再向右。可切换 Token、请求和费用，蓝色越深代表该时段的数值越高。灰格表示没有观测记录，费用视图中的斜纹表示全部或部分请求未定价。悬停或按方向键可查看时段和数值。
- **模型健康时间线**　蓝格展示已记录的响应数。另起一行按轮次展示完成、失败和中断，成功率只计完成和失败。将鼠标移到格子上或聚焦后按方向键查看，展开「查看失败详情」可读到已知的错误类别和轮次用时。
- **本机刷新**　概览打开时后台约每分钟复查一次。点击右上角的刷新按钮可立即复查，不增加账号或额度查询。切换周期或热力图指标使用已有汇总。用 `node scripts/generate-offline-previews.ts --local-overview-only` 可生成模拟预览 `output/local-overview/index.html`。

#### 重置雷达

点击右上角的「重置雷达」，查看下一次公开预告、重置历史和公告。**预告倒计时只表示距离公开计划还有多久。** 要确认个人额度，请查看页面底部的「我的账号」。每周额度使用浅绿色圆环和圆点，剩余不足 20% 时标红。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/reset-radar-dark.png">
  <img src="src/resource/readme/reset-radar.png" alt="重置雷达示例，顶部显示预告倒计时，历史日历用绿色标记自动重置、黄色标记发放重置卡，底部显示账号额度和 1 张可用重置卡">
</picture>

- **公共预告**　重置雷达自动开启，多个窗口共享一次同步。在会话和概览中每 2 分钟从 [Codex Resets](https://codex-resets.com/) 检查预告，在「重置雷达」中每分钟检查，也可点击右上角的「同步雷达」。历史每 15 分钟同步，有新事件时提前补齐。遇到限流会延后重试，主源异常时才使用 [Reset Beacon](https://resetbeacon.com/)。第三方请求不含账号、会话或额度。
- **打开即显示**　追踪页会先显示已有数据，再静默更新。主源的公开预告和历史保存在 `.runtime/public-radar.json`，客户端再次启动时也能读取。首次使用且没有缓存时需要等待第一次同步。断网或数据过期时会标明状态，过期预告不会继续倒计时。关闭客户端后不会额外运行同步程序。
- **我的账号**　点击「核验账号」可核验当前额度、可用重置卡和普通额度许可。手动核验有防连点保护。未返回卡数时显示「未提供」，明细截断时只展示已知记录。助手不会使用重置卡或执行重置。预告到点后若没有执行证据，页面会显示「超时待确认」。
- **历史和公告**　点日历中的彩色方块筛选当天记录。次数按去重后的公告与观测记录统计，包含自动重置和发卡，预告不计入。平均间隔与最长等待取相邻记录时间差的均值和最大值，距上次已过另计。未取全时标为样本。时间按本机时区显示，公共记录无法证明个人到账。

### 工作目录与 Git 分支

1. 点击输入框上方的文件夹名，例如 `atlas`，在资源管理器中打开当前工作目录。普通目录只显示文件夹。发现多个仓库时，先选择要操作的仓库。
2. 点击分支名 `main`，直接查看本地分支列表。带锁的分支已被其他工作树占用，行内会显示占用路径。每次打开菜单都会核对仓库状态，列表打开期间每 10 秒自动复查。
3. 选中目标分支，例如 `feature/search`。核对仓库路径和切换方向，在 **45 秒内**点击“确认切换”。按 Esc 或点击“取消”即可放弃。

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

切换会更新工作区文件。只有任务已结束、工作区干净、目标分支可用时才能切换。点击确认后助手会再次检查，条件不满足时仍可查看分支。助手不会自动暂存、提交、贮藏改动或操作远端。

<details>
<summary>查看新会话和窄窗口下的布局</summary>

新会话尚未产生上下文和速度数据，额度会直接显示在“批准”按钮右侧。

![新会话的批准与模型选择按钮之间显示单周额度 57%](src/resource/readme/draft.svg)

窗口变窄或模型选择器变宽时，助手会先缩小间距，再收起数字，保留可点击的图标。空间仍然不足时，指标会暂时隐藏。加宽窗口或收起遮挡输入框的菜单即可恢复。

![窄窗口深色布局，底栏依次保留上下文、速度和额度图标](src/resource/readme/small-dark.svg)

</details>

## 日常操作

自动挂载开启后，日常直接点原图标。以下脚本用于管理和排查，均在项目根目录中。

| 目的 | 双击文件 | 结果 |
| --- | --- | --- |
| 手动启动 | `scripts/launchers/Start-DesktopPlugin.cmd` | 从完全退出的状态启动客户端并连接插件。已有普通窗口时会保留并提示。 |
| 检查连接 | `scripts/launchers/Get-DesktopPluginStatus.cmd` | 查看插件版本、连接状态、可见窗口数和自动跟随状态。 |
| 修复普通窗口 | `scripts/launchers/Repair-DesktopConnection.cmd` | **先保存草稿并等任务结束。** 助手等待 8 秒复查，确认后退出并重开客户端，90 秒未确认则取消。 |
| 隐藏或恢复插件 | `scripts/launchers/Pause-DesktopPlugin.cmd` / `scripts/launchers/Resume-DesktopPlugin.cmd` | 保留连接，随时恢复，无需重启。 |
| 开启或关闭自动跟随 | `scripts/launchers/Enable-DesktopAutoFollow.cmd` / `scripts/launchers/Disable-DesktopAutoFollow.cmd` | 管理后续启动行为，保留当前窗口和已有连接。 |
| 结束本次连接 | `scripts/launchers/Stop-DesktopPlugin.cmd` | 移除控件并断开连接，客户端保持打开。下次完整启动时才能重新连接。 |

## 更新与移除

**更新到 GitHub 最新版**　在项目根目录打开 PowerShell，逐行运行以下命令。如果拉取失败，先处理 Git 提示。

```powershell
git pull --ff-only
npm.cmd ci --ignore-scripts
npm.cmd run update
```

`git pull` 下载新代码。`npm.cmd run update` 和双击 `scripts/launchers/Publish-LocalUpdate.cmd` 都只检查并发布本地代码。概览、热力图、雷达和聊天底栏都支持热更新，可用 `scripts/launchers/Get-DesktopPluginStatus.cmd` 核对插件版本和更新结果。

**默认自动热更新**　客户端通过 Powertools 成功连接后，助手会在后台监听本项目 `src` 顶层的 TypeScript 文件，并检查尚未发布的改动。只在可信目录安装和运行 Powertools，因为更新会执行该项目的检查和测试。关闭客户端后监听退出，下次连接时自动恢复。开关只保存在项目的 `.runtime` 中。

保存后会自动执行类型检查和项目测试，通过后整体切换插件，客户端保持运行。检查失败时继续使用原版本。修正源码或相关测试后会重试。发布包含当时全部符合条件的源文件，包括其他窗口尚未提交的修改。启动器、管道宿主及其他 `scripts` 脚本不在插件包内，宿主改动需要下次正常启动才加载。

用 `npm.cmd run watch:status` 查看后台监听。检查中显示 `checking`，失败显示 `check-failed`，此时可运行 `npm.cmd run check` 查看错误。核对 `source` 和 `release` 是否一致即可判断当前源码是否已切换。用 `npm.cmd run watch:off` 关闭后台监听，关闭状态在下次连接后仍然有效。用 `npm.cmd run watch:on` 恢复监听。

**旧快捷方式迁移**　项目根目录原有的双击脚本已迁到 `scripts/launchers/`，名称按实际操作区分。可在文件资源管理器手动修改已有快捷方式的目标，也可以执行上表对应的 npm 或脚本命令。既有自动跟随继续使用兼容入口。首次切换需要在允许的窗口重新启动助手，以载入新版快照读取规则。

| 旧入口 | 新入口 |
| --- | --- |
| `P1-Start.cmd` | `scripts/launchers/Start-LegacyDebugPort.cmd` |
| `P1-Update.cmd` | `scripts/launchers/Publish-LocalUpdate.cmd` |
| `P5-Start.cmd` | `scripts/launchers/Start-DesktopPlugin.cmd` |
| `P5-Status.cmd` | `scripts/launchers/Get-DesktopPluginStatus.cmd` |
| `P5-Repair.cmd` | `scripts/launchers/Repair-DesktopConnection.cmd` |
| `P5-Auto-On.cmd` / `P5-Auto-Off.cmd` | `scripts/launchers/Enable-DesktopAutoFollow.cmd` / `Disable-DesktopAutoFollow.cmd` |
| `P5-Pause.cmd` / `P5-Resume.cmd` | `scripts/launchers/Pause-DesktopPlugin.cmd` / `Resume-DesktopPlugin.cmd` |
| `P5-Stop.cmd` | `scripts/launchers/Stop-DesktopPlugin.cmd` |

**移动或卸载**　先运行 `scripts/launchers/Disable-DesktopAutoFollow.cmd` 移除登录项，再运行 `scripts/launchers/Stop-DesktopPlugin.cmd` 断开当前连接。运行 `npm.cmd run watch:off` 保存关闭状态。若启用了 `npm.cmd run watch`，请按 Ctrl+C 停止前台监听。

- 移动项目后，如需自动跟随，在新位置重新运行 `scripts/launchers/Enable-DesktopAutoFollow.cmd`。
- 卸载时，确认已备份自己的改动，再删除项目文件夹。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 提示无法核对商店启动别名或本地发布 | 确认已安装当前用户的商店版客户端，检查 `chatgpt-desktop.exe` 启动别名和 Node.js 版本，再运行 `npm.cmd run update`。 |
| 提示“当前 ChatGPT 已普通启动，没有挂载插件” | 确认自动挂载已开启。保存草稿、等任务结束，从托盘完全退出后再点原图标。 |
| 已连接但只看到额度 | 还没发送消息时只显示账号额度。首轮发送后，如果输入框暂缺会话 ID，助手会用侧栏选中的本地会话和当前页面的最新轮次核对本地记录。匹配后，有用量就显示上下文，有可计时的回复就显示速度。Git 栏仍需输入框提供会话 ID。 |
| 已连接但所有图标都不见了 | 切回有输入框的 Codex 对话，收起菜单、加宽窗口。若状态显示已暂停，运行 `scripts/launchers/Resume-DesktopPlugin.cmd`。 |
| 点击 Windows 通知后又打开一个没有插件的客户端 | 运行 `scripts/launchers/Get-DesktopPluginStatus.cmd` 核对启动名称。如果仍在使用旧启动名称，等任务结束并保存草稿，从系统托盘完全退出所有 ChatGPT 实例，再按原方式启动。只关闭窗口或热更新插件不会更换启动名称。 |
| 运行 `scripts/launchers/Stop-DesktopPlugin.cmd` 后无法恢复 | `scripts/launchers/Resume-DesktopPlugin.cmd` 仅用于暂停后恢复。停止会断开管道，请完全退出客户端后再次启动。 |

<details>
<summary>连接方式与数据范围</summary>

启动器仍通过商店别名启动，将命令行中的程序名设为 Windows 通知使用的 `ChatGPT.exe`。这样两种入口使用相同的默认浏览器配置，通知对应的对话由客户端原有的点击回调打开。助手不读取通知正文，也不根据最近活跃时间猜测对话。`npm.cmd run status` 的 `nativeLaunchName` 只表示启动名称是否匹配，无法核对时为 `null`。

从完全退出状态点击 Windows 通知时，助手会保留原始数字标记，在带管道重开时交还给 ChatGPT。如果原通知已失效或客户端已丢失对应的会话信息，助手无法单凭标记恢复目标会话。通知跳转和插件连接需要分别验证。

桌面插件通过 `--remote-debugging-pipe` 和继承管道访问桌面页面，不为插件开放网络调试端口。只在信任的项目目录中运行脚本。旧版 `scripts/launchers/Start-LegacyDebugPort.cmd` 仅供兼容性测试，使用本机随机调试端口，其他本机进程可能访问。完全退出该实例后端口才会关闭。

聊天底栏只读取匹配的会话。周期概览通过只读 SQLite 和本机活动、归档会话文件核对当前工作空间和创建成员，包含同一成员的其他本机会话。无法确认归属的记录会排除。统计只在内存中保留，不保存正文副本或上传会话内容。额度优先跟随已核验的客户端读数，必要时通过 Codex App Server 向官方服务查询。离线预览只使用模拟数据。

</details>

<details>
<summary>开发、测试与状态诊断</summary>

| 命令 | 用途 |
| --- | --- |
| `npm.cmd run check` | 运行 TypeScript 检查和自动化测试。 |
| `npm.cmd run preview` | 重新生成输入框和追踪页离线预览。只生成追踪页可运行 `node scripts/generate-offline-previews.ts --tracker-only`。 |
| `node tests/desktop/git-menu-check.mjs` | 生成预览后，用 Playwright 和本机 Chrome 离线检查仓库选择、分支列表、键盘导航、翻页和切换确认。 |
| `node tests/desktop/tracker-check.mjs` | 生成预览后，用 Playwright 和本机 Chrome 离线检查同帧挂载、页面交互和布局，截图与帧记录写入 `output/tracker`。Chrome 路径可用 `CHROME_PATH` 指定。 |
| `npm.cmd run watch` | 在前台临时监听 `src`，检查通过后发布本地版本。按 Ctrl+C 停止。已开启后台监听时无需重复运行。 |
| `npm.cmd run watch:on` / `watch:status` / `watch:off` | 恢复、查看或关闭默认随 Powertools 连接开启的后台监听。 |
| `npm.cmd run status` | 输出 JSON。查看连接状态 `phase`、已绑定窗口数 `bound`、等待匹配的额度窗口数 `quotaOnly` 和更新结果 `update`。`contextVisible` 和 `speedVisible` 分别统计可见的上下文和速度按钮，未取得显示状态时为 `null`。 |
| `npm.cmd run check:metrics` / `npm.cmd run check:git` | 在含有 `CODEX_THREAD_ID` 的 Codex 会话终端中核对统计或 Git 状态。 |
| `npm.cmd run check:quota` | 联网查询当前账号的额度周期和剩余比例，输出省略账号与原始响应。 |

热更新结果中，`updated` 表示已切换，`rolled-back` 表示已回退，`kept` 表示保留原版本，`incomplete` 表示发布文件不完整。

启动器、自动跟随和登录项测试分别使用 `npm.cmd run test:launcher`、`npm.cmd run test:follow`、`npm.cmd run test:login`。隔离桌面测试需要 PowerShell 7.4 以上，会临时打开独立空配置的客户端。完整命令见 [package.json](package.json)。

</details>

输入框的圆环、速度表和颜色规则改编自 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools/blob/74a9856010c0d826a5d5f77bfba29b2582c54fb4/lib/native-ui.js#L8151-L8204)，原作采用 [MIT 许可](licenses/agy-powertools.txt)。

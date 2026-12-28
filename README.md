# Codex Powertools

在 Windows 和 Ubuntu 的 Codex 输入框旁查看**上下文、生成速度和剩余额度**，打开项目目录或切换 Git 分支。点击侧栏的 **Powertools**，查看周期用量和额度重置预告。

[Windows 安装](#windows-安装) · [Ubuntu 安装](#ubuntu-安装) · [CLI 使用](#cli-使用) · [功能图解](#功能图解) · [日常操作](#日常操作) · [更新与移除](#更新与移除) · [常见问题](#常见问题)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/overview-dark.svg">
  <img src="src/resource/readme/overview.svg" alt="输入框上方是 atlas 项目和 main 分支，批准按钮右侧依次显示上下文已用 54%、生成速度 48.0 tok/s 和剩余额度 88% / 74%">
</picture>

**v0.6.0 新增**　[任务中心](#6任务中心) · [等待统计](#7等待统计) · [对话导出](#8对话导出) · [任务交接](#9任务交接)

**免安装预览**　下载 [输入框工具栏](src/resource/previews/composer-panel.html) 或 [用量概览与重置雷达](src/resource/previews/usage-overview-and-reset-radar.html) 的 HTML 文件，用浏览器打开。预览和图解均使用模拟数据。

## Windows 安装

**Windows x64** 需要 [Node.js 24 或更高版本](https://nodejs.org/)。桌面功能需要 Microsoft Store 版 Codex（`OpenAI.Codex`）。原生底栏需要可在日常终端运行的 Codex CLI。分支功能需要 [Git for Windows](https://gitforwindows.org/)。安装器只检查依赖。源码开发还需要 npm。

### 1、源码安装

在长期保留的目录打开 PowerShell。已有仓库请直接进入项目根目录，跳过克隆。使用包含 `install.ps1` 的版本。

```powershell
git clone https://github.com/Libiyi0903/codex-powertools.git
Set-Location .\codex-powertools
node --version
git --version
codex --version
.\install.ps1 -Plan
```

核对计划后，保存草稿，等待任务结束，从托盘完全退出 ChatGPT。源码安装会先做类型检查和测试，再生成本地桌面快照。

```powershell
npm.cmd ci --ignore-scripts
.\install.ps1 -Apply
.\codex-pt.cmd doctor
```

默认启用桌面和 CLI。只要其中一端可传 `-Desktop` 或 `-Cli`。用 `-NoAutoFollow` 保持登录项不变，`-NoStatusline` 保留现有底栏。已有自定义底栏时先询问。可选 `-AddToPath` 将目录加入用户 PATH，新开的终端可直接输入 `codex-pt`。原来的 `codex` 命令不变。

### 2、离线压缩包安装

在 [项目发行页](https://github.com/Libiyi0903/codex-powertools/releases) 找到同一版本的 `powertools-win32-x64.zip` 和 `powertools-win32-x64.json`，将两者放在同一目录。仅在提供这两个附件的版本上使用。核对下载来源和发行页摘要后，在可信的项目目录运行以下命令。也可先将已核对的 ZIP 解压到单独的临时目录，使用其中的安装器。保留原 ZIP 供校验。

```powershell
$zip = Join-Path $HOME 'Downloads\powertools-win32-x64.zip'
Get-FileHash -Algorithm SHA256 -LiteralPath $zip
.\install.ps1 -Archive $zip -Plan
.\install.ps1 -Archive $zip -Apply
```

默认目标是 `$env:LOCALAPPDATA\CodexPowertools`，可通过 `-Target` 指定本机新目录。不需要 npm 依赖。离线检查可以发现包与清单不匹配，无法独立证明两者来自可信来源。已有源码安装时，可直接用“设置 → 关于”切换发行包，避免创建两个安装目录。

### 3、一条命令安装

在已取得的可信项目或解压目录内运行，使用公开发行清单，看到版本与包大小后再确认。测试渠道可将 `main` 改为 `dev`。尚无对应附件时会停止。

```powershell
.\install.ps1 -Release main -Apply
```

### 4、AI 安装

```text
请在 Windows 本机安装 Codex Powertools 桌面和 CLI。
1. 检查官方桌面、独立 codex、Node.js 24+ 和 Git，缺少依赖时给我手动补齐步骤。
2. 使用 https://github.com/Libiyi0903/codex-powertools 的可信版本。先定位已有安装，保留开发仓库、分支、未提交文件、窗口和草稿。不要创建重复安装。
3. 用 install.ps1 -Plan 展示目标目录、来源、底栏与自动挂载计划。默认不改 PATH。已有自定义底栏时保留，单独问我是否替换。
4. 我确认后用同一安装器加 -Apply，优先使用正式包。当前没有发行附件时说明情况。需要改用源码、安装开发依赖或退出客户端时先告诉我。
5. 用 codex-pt.cmd doctor、desktop status 和 statusline status 检查。分别报告安装、挂载与仍需实机验收的项目。不要代我推送、发版或关闭窗口。
```

### 5、启动与核验

点击原来的 ChatGPT 图标，进入本地 Codex 对话，核对输入框旁的指标栏和 Git 工具栏。打开侧栏 **Powertools → 设置 → 关于** 查看版本。运行 `.\codex-pt.cmd desktop status` 核对是否已连接。关闭了自动挂载时，可在客户端完全退出后双击 `scripts\launchers\Start-DesktopPlugin.cmd`。

> [!WARNING]
> 开启自动挂载后，助手会等待新窗口连续响应，再检查插件连接。需要挂载时，客户端会**正常退出并重开一次**。检查期间可以操作其他应用，鼠标路过 Codex 窗口也不会打断挂载。在新启动的客户端窗口内按键、点击或滚动，助手会保留该实例，即使随后切到其他窗口也不会重试。助手不读取按键内容。
>
> 如果 Windows 首次关闭失败，助手只在启动初期、进程身份未变且该客户端窗口没有新操作时再尝试一次正常退出。无法确认输入状态时会保留窗口，不会强制关闭。

## Ubuntu 安装

**Ubuntu x86_64 桌面** 可以从本机源码独立安装、更新和卸载，无需 Windows、VMware、共享目录或 npm 依赖。下列命令都用普通用户执行，不加 `sudo`。在 Ubuntu 22.04.5 和 `chatgpt` 26.1218.51550 上，已在隔离环境验证独立安装、原图标启动后自动挂载、更新和卸载。双端热更新另在配对环境验证。

### 1、准备本机环境

1. 先安装 amd64 的 ChatGPT 桌面 deb 包，确认能从应用菜单的原图标进入 Codex。安装器核对 dpkg 包归属、文件和启动方式。其他版本需通过兼容性检查，Snap、Flatpak 和 AppImage 不在此流程内。
2. 准备系统 Python 3.10+ 和 [Node.js 24.x 的最新 Linux x64 补丁版](https://nodejs.org/)。使用 nvm 等版本管理器时，先在当前终端选好 Node。安装器会记录实际路径，请保留这个版本。
3. 从[项目仓库](https://github.com/Libiyi0903/codex-powertools)选择包含 `scripts/installer/ubuntu-source.py` 的可信版本。克隆或解压到自己的本机目录，例如 `~/codex-powertools`。已有源码可直接进入根目录。不要在共享挂载点上安装。

```bash
cd ~/codex-powertools
dpkg-query -W chatgpt
/usr/bin/python3 --version
node --version
sh ./install.sh --desktop --plan
```

### 2、安装与核验

预检显示 `planned` 后，核对入口和模式。新安装默认显示「独立」。如果已有自定义的 `chatgpt.desktop` 或入口被手动修改，安装器会停止并保留原文件。

```bash
sh ./install.sh --desktop --apply
sh ./install.sh --desktop --status
```

1. `installed` 表示已写入用户入口，`unchanged` 表示版本相同。默认入口为 `~/.local/share/applications/chatgpt.desktop`，运行文件保存在 `~/.local/share/codex-powertools-desktop/releases/`。系统程序和登录目录保持原样。
2. `next-start` 表示尚未确认当前进程已加载这个版本。安装器会保留现有窗口。等应用下次完全退出后，从**原 ChatGPT 图标**启动，进入 Codex 并展开侧栏。只关闭窗口可能仍有后台进程，直接运行 `/usr/bin/chatgpt` 会跳过用户入口。
3. 独立环境首次登录时可能显示 `waiting` 或 `reconnecting`。完成登录并进入 Codex 后，等侧栏出现 **Powertools**，再执行 `sh ./install.sh --desktop --status`，核对挂载为 `mounted`。第一次打开可能还没有本机用量记录。

**检查启动日志**　如果停在 `connecting` 或显示 `failed`，请在下次启动前检查接收器日志。启动器通过预检后才会创建新日志，请核对文件时间。日志仅在本机保留最近 128 条，字段为检查阶段、结果、相对启动时间（毫秒）和尝试次数，不记录对话、账号、路径或原始异常。

```bash
log="${XDG_STATE_HOME:-$HOME/.local/state}/codex-powertools-desktop/receiver.jsonl"
stat -c '%y' "$log"
tail -n 32 "$log"
```

`protocol` 检查通信协议，`identity` 核对进程归属，`prepare` 和 `tick` 记录工作线程准备与首次检查。冷启动时，单次查询超过 3.5 秒会在原连接上重试，协议查询最多 5 次，进程查询最多 2 次。若随后出现 `ok` 和 `mounted`，无需手动处理。`unsupported`、`mismatch` 或 `exhausted` 会停止本次挂载并保留客户端窗口。

### 3、Ubuntu 更新与卸载

**在客户端更新桌面插件**

1. 打开 **Powertools → 设置**。在「通用」暂停或恢复桌面增强，在「系统与维护」核对独立安装、双端开发或发行包及当前版本。首次安装的基线取自源码或解压包的 `package.json`，通过设置安装的版本取自发行清单。
2. 在「关于」选择稳定版或测试版，点 **检查更新**。默认在启动挂载后和每 12 小时检查一次。关闭自动检查后仍可手动检查。仅接受项目 GitHub Releases 上相互匹配的 `powertools-linux-x64.json` 与 `powertools-linux-x64.zip`。若该版本尚无 Ubuntu 发行包，请保留当前版本或从可信的新版源码更新。
3. 发现新版后可查看说明、选择 **稍后** 推迟 12 小时，或点 **现在更新** 并确认。收起面板，保留当前客户端。接收器复核清单、文件大小、SHA-256 和桌面状态，验证新插件挂载后才切换。若持续忙碌导致确认过期，可在任务结束后重新检查。安装失败会保留原版本或尝试恢复。可在「系统与维护」切回原图标安装的版本。
4. **空闲时自动热更新** 默认关闭。授权当前渠道后，只有客户端和宿主协议符合发行包兼容声明、同一大版本且所有会话连续空闲至少 30 秒时才允许自动安装。切换渠道会撤销授权。**检测空闲** 只返回本次检测结果，不会授权安装。

设置页更新只替换桌面插件。启动器、独立 CLI 和系统 ChatGPT 保持原样。偏好、渠道和已验证版本保存在用户状态目录 `codex-powertools-desktop/maintenance/`，与登录目录分开。启动日志中的 `maintenance/ready` 表示管理模块已就绪，手动检查结果为 `checked`、`no-release` 或 `check-failed`。

**更新启动器和本机安装基线**　旧版启动器没有设置模块时也用此流程。Git 克隆的干净工作区可先运行 `git pull --ff-only`。使用源码压缩包时，先将新版解压到新的本机目录。进入新版项目根目录执行以下命令。预检失败时原入口继续有效。新的原图标安装版本生效时优先使用该基线，保留渠道并重新确认自动安装授权。

```bash
sh ./install.sh --desktop --update --plan
sh ./install.sh --desktop --update --apply
sh ./install.sh --desktop --status
```

**卸载桌面插件**　保留源码、官方客户端、账号、会话和 CLI。移除用户入口后，原图标恢复系统启动方式。客户端仍在运行时会保留可能正在使用的版本文件，等它自然退出后再执行一次卸载即可清理可核验的版本。

```bash
sh ./install.sh --desktop --uninstall --plan
sh ./install.sh --desktop --uninstall --apply
sh ./install.sh --desktop --status
```

### 4、开发热更新与独立模式

- 独立安装直接使用 Ubuntu 本机快照，不读取 Windows 更新目录。更新安装器或启动组件后，下次从原图标启动时生效。
- 已配对的开发机执行普通安装或更新会保留原配对。Windows 的本地 `biyi` 监听继续通过共享目录发布签名更新，Ubuntu 验证后在空闲时切换插件。插件界面更新无需重启。Windows 端可用 `npm.cmd run watch:status` 和 `npm.cmd run watch:ubuntu -- status` 检查两端状态。
- 双端开发模式可检查发行包，默认继续接收开发更新。只有手动确认切换到 Ubuntu 发行包才会暂停开发热更新，配对仍保留。在「系统与维护」切回双端开发版即可恢复。只有决定取消配对时，才用 `sh ./install.sh --desktop --update --standalone --apply`。

### 5、可选的 Ubuntu CLI

安装 CLI 与桌面挂载相互独立。CLI 要求源码目录、安装路径及其父目录不能由用户组或其他用户写入。新建目录前可在当前终端执行 `umask 022`。需要原生底栏时先准备能在终端运行的 `codex`。只安装独立命令时，给前两行都加上 `--no-statusline`。

```bash
sh ./install.sh --cli --plan
sh ./install.sh --cli --apply
~/.local/bin/codex-pt doctor
```

卸载 CLI 先执行 `~/.local/bin/codex-pt uninstall --plan`，核对后执行 `~/.local/bin/codex-pt uninstall --apply`。

CLI 直接引用安装时的源码目录和 Node 路径。在同一目录更新源码后，下次运行命令就会使用新版。要换目录或删除旧 Node，请先用旧入口卸载 CLI，再从新环境安装。桌面更新不会迁移 CLI。

### 6、AI 安装提示词

```text
请在 Ubuntu 本机为当前用户安装 Codex Powertools 桌面版。
1. 核对 amd64 的 chatgpt deb 包、系统 Python 3.10+、Node.js 24.x 和本机源码目录。不要使用 sudo 或修改系统程序。
2. 先执行 sh ./install.sh --desktop --status 和 sh ./install.sh --desktop --plan。保留已有配对、自定义图标、登录和草稿。
3. 核对计划后执行 sh ./install.sh --desktop --apply，已有安装需要换版时用 --update --apply。不要替我退出、重启客户端或安装 CLI。
4. 再执行 sh ./install.sh --desktop --status，分别报告安装结果、模式和当前进程挂载状态。若为 next-start，等我下次正常打开后再验收。
```

## CLI 使用

以下为 Windows PowerShell 示例。Ubuntu 安装 CLI 后，在终端用 `~/.local/bin/codex-pt --help` 查看可用命令，桌面挂载请用 [Ubuntu 安装与核验](#2安装与核验) 中的状态命令。

**核验原生底栏**

1. 在日常 PowerShell 中运行 `codex --version`，再从一个 Git 项目运行 `codex`。如果只看到 `? for shortcuts`，先等启动完成。底栏出现在快捷键提示的上一行，加载期间可能短暂显示 `Initializing status line…`。无需向模型发消息。
2. 底栏固定使用标准模式。核对模型、项目目录与分支，例如 `⎇ main ●`。分支名后的圆点表示工作树有改动。新会话的上下文读数可能暂为 `—`，额度会随 CLI 提供的数据补齐。
3. 如果启动完成仍未显示，在 Codex 输入 `/statusline`，选择 **Choose a status line provider → Codex Powertools**。标有 `(current)` 表示已选中。若看到读取错误，可重新选中以重试。若列表中没有该项，在 PowerShell 运行 `codex mcp get codex_powertools` 和 `.\codex-pt.cmd statusline status` 核对注册。
4. 仅当尚未注册时运行 `.\codex-pt.cmd statusline enable`，再新开一个 CLI 会话。已有自定义提供方时，确认替换后再加 `--replace`。停用可用 `.\codex-pt.cmd statusline disable`。

**独立面板** 在 PowerShell 另开一个标签页运行 `.\codex-pt.cmd dashboard`。原生对话界面仅显示底栏，独立面板需要单独启动。

| 命令 | 用途 |
| --- | --- |
| `.\codex-pt.cmd doctor --json` | 离线核对运行环境、CLI 来源及底栏注册状态 |
| `.\codex-pt.cmd dashboard` | 左右键切换概览、额度、模型、Git、雷达，上下键滚动，R 刷新，Q 或 Ctrl+C 退出 |
| `.\codex-pt.cmd quota --details` | 查询额度与重置时间，只读查看重置卡 |
| `.\codex-pt.cmd session --thread <会话ID>` | 核验当前成员的指定本机会话，显示上下文、输入、缓存、输出和估算速度 |
| `.\codex-pt.cmd usage --period 7d --origin cli` | 本机按响应去重。来源可选 `all`、`desktop`、`cli`、`unknown`。周期可选 `cycle`、`today`、`7d`、`30d`、`24h`、`latest` |
| `.\codex-pt.cmd usage --source workspace` | 查看官方工作空间汇总，不能叠加本机来源和周期筛选 |
| `.\codex-pt.cmd git status` 或 `.\codex-pt.cmd radar` | 查看当前仓库与分支占用，或查询公共重置公告 |
| `.\codex-pt.cmd desktop status` | 检查挂载。支持 `start`、`pause`、`resume`、`stop`，停止助手保留客户端 |

查询可加 `--json`。缺失值显示 `—` 或 `null`。没有个人周重置锚点时改用 `--period 7d`。无逐轮或逐响应来源证据时归入“来源未知”，仍计入合并。工作树变化会让底栏在下一次宿主读取时刷新，有列宽信息时窄屏自动收缩，无法获取宽度时由宿主换行。

## 功能图解

### 1、上下文与生成速度

**上下文圆环**按当前对话最近一次请求的总 Token 数（含输入和输出）除以窗口上限计算，和客户端的背景信息窗口一样取整。点击圆环可查看更精确的占比、输入分类估算和本步输出。缓存命中率只按输入量计算。编辑或回退对话后，插件会跟随本地索引切换记录，等新记录可用后再显示读数。

点击**速度表**查看会话累计 Token 和近期回复片段的估算速度。悬停或用方向键可查看单段速度、滚动速度和缓存命中率。「统计口径」列出步数分类、未缓存输入、有效正文 Token、有效片段数与本轮用时。用量同步期间，累计值保留最近一次可核实的读数。

会话统计和用量概览共用速度算法。平均速度按有效正文 Token 总数除以片段总秒数计算。单段速度来自这段正文的 Token 数和客户端记录的起止时间。最近速度取同一会话、同一模型最近 5 段的时长加权中位数，滚动峰值取历次最近速度的最大值。只有一段时先显示该段估速，后续不把它单独计入峰值。图中均值只统计展示的最近 14 段。速度反映客户端收到正文的节奏，工具等待时间不计入。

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

### 3、用量概览

点击侧栏「更多」下方的 **Powertools**，默认查看「本轮周限额内用量」。顶部显示数据更新时间、距周限额重置的时间和统计起止时间。切换统计范围时，周限额倒计时保持可见，重置时间无法核实时显示「—」。最近 24 小时从数据更新时间往前推算，近 7 日和近 30 日按本地日历统计，均含今天。参考费用按[标准 API 费率](https://developers.openai.com/api/docs/pricing)估算，实际扣费以账单为准。

桌面概览汇总当前成员在本机的桌面、CLI 和来源未知的记录。**模型请求次数**按有用量记录的响应 ID 去重，以千分位显示完整次数。下方的**轮次结果**按轮次结束时间统计完成、失败和中断。一轮对话可以包含多次模型请求。Token 用量从 1,000 起用 K、M、B 缩写，悬停可查看完整数值。

点击概览顶部更新时间右侧的圆形按钮即可刷新，已选周期保持不变。重置雷达的同步按钮在「上次同步」旁，只更新公共预告和历史记录，仍遵守数据源的缓存周期。查看个人额度和重置卡请点「核验账号」，查询插件新版本请在设置页点「检查更新」。

在「模型健康时间线」下方，**Token 分布**和**费用分布**按模型显示用量及占比，费用占比只计算已定价的响应。点击图例可查看模型明细。

**按工作目录统计**依据每轮记录的工作目录归组，包含未加入项目的会话。Windows 默认会话目录附上目录日期，例如「报告 · 2026/12/26」。仍有重名的目录用「同名目录 A、B」区分，无法确认的记录归入「未归属」。切换 Token、请求或费用后，可展开目录查看各模型的用量。

**模型数据**还显示缓存命中率、平均首 Token 延迟和正文速度。概览只统计所选周期内可归属到单一模型的已完成轮次的计时样本，滚动窗口按会话分开计算。会话面板会即时计入当前轮已结束的回复片段。缺少可靠记录时显示「—」。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/usage-overview-dark.png">
  <img src="src/resource/readme/usage-overview.png" alt="用量概览示例，306 次请求下方显示完成 32 轮、失败 1 轮、中断 1 轮，右侧显示 8.97M Token 和 34.92 美元参考费用">
</picture>

### 4、重置雷达

点击概览右上角的「重置雷达」，查看公开预告、历史记录和公告。**预告到点不代表个人额度已重置。** 在「我的账号」中点击「核验账号」可查看额度和可用重置卡，插件不会用卡或执行重置。

同步失败一次时，雷达会继续显示有效缓存。「公共数据已过期」表示缓存需要更新，历史记录仍可查看。「预告时间已过，等待确认」表示已到预告时间，尚未收到执行记录。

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

### 6、任务中心

打开侧栏 **Powertools → 任务分析**，集中查看多个窗口里的任务。顶部显示本机和 Dot 的可见范围及最近核验时间。统计范围限于当前工作空间内已发现的、属于当前成员的任务。

选择「进行中」「最近结束」或「需关注」，再按来源、项目和状态筛选。按「等待最长」排序可以先处理等你最久的任务，按「Token 最多」排序可以比较用量。筛选只改变列表，顶部汇总保持不变。

图中的 Dot 任务显示「关联未核实」。你仍能看到它在运行，响应和 Token 显示 `—`，不计入顶部合计。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/task-center-dark.png">
  <img src="src/resource/readme/task-center.png" alt="任务分析列出本机和 Dot 的任务，侧栏显示需关注 1，排在首位的 atlas 任务正在等待审批">
</picture>

### 7、等待统计

点击任务名前的三角箭头，展开时间明细和子任务。图中的「本机任务 1」已历时 12 分钟，其中运行 4 分钟、等待子任务 2 分钟、等待审批 6 分钟。**等待用户**一栏只累计等你回复或审批的时间。

开启「长时间等待提醒」后，插件会把已确认连续等待回复或审批满 5 分钟的任务标为「需关注」。点击侧栏的 **需关注 1** 可直接筛出图中的任务，点击蓝色任务名回到原会话处理。

列表底部汇总**最近 30 天**已结束的等待，包含待回复、待审批和等待子任务。图中已记录 8 次，共 26 分钟。正在等待的这次审批结束后才会计入。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/wait-statistics-dark.png">
  <img src="src/resource/readme/wait-statistics.png" alt="展开待审批任务，已历时 12 分钟，等待用户 6 分钟，底部显示近 30 天已记录等待 8 次、共 26 分钟">
</picture>

### 8、对话导出

点击输入框底栏的**方框箭头 ↗**，打开「对话导出与任务交接」。选择 **导出 Markdown**，可以保存当前对话的全部可见轮次，也可以只选几轮问答。导出不调用 AI，只包含用户消息、最终回复和附件名称。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/chat-entry-dark.png">
  <img src="src/resource/readme/chat-entry.png" alt="输入框底栏，额度 88% / 74% 右侧的方框箭头是对话导出与任务交接入口">
</picture>

1. 点「读取可见轮次」，默认全选。只想导出第 2 轮时，先点「清空选择」，再勾选「第 2 轮」。
2. 准备发给别人时，将「用途」选为「外部分享」，点「预览 Markdown」。图中的网址已替换为 `〔链接〕`。请再检查正文和附件名中是否还有敏感信息。
3. 修改过预览时，先点「复查编辑」。确认内容后勾选「我已逐项复核」，再点「复制 Markdown」。支持保存文件的窗口也可以点「另存为…」。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/chat-export-dark.png">
    <img src="src/resource/readme/chat-export.png" alt="外部分享示例，3 轮对话中只选第 2 轮，Markdown 预览已隐藏网址，复核后可以复制或另存为文件" width="560">
  </picture>
</p>

### 9、任务交接

想在新对话里继续同一个任务，可以让原会话的 AI 整理一份交接稿。**v0.6.0 采用手动交接**，由你决定何时发送生成指令、把交接稿交给哪个对话。

1. 点击输入框底栏的方框箭头，选「任务交接」→「查看生成指令」。核对后点「已复核，复制生成指令」，关闭弹窗，在**原会话**粘贴并发送。这会增加一轮对话，可能消耗额度。
2. 复制 AI 的最终回复，重新打开「任务交接」，在「手动导入交接稿」中粘贴，点「导入并复查」。
3. 核对「目标与约束」「工作进度」「项目现场」「验证与风险」「接续」五部分。如果改过内容，点「复查编辑」。
4. 勾选「我已逐项复核」，点「复制交接内容」，再粘贴到**新对话**。关闭弹窗会放弃临时稿，请先复制。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="src/resource/readme/task-handoff-dark.png">
    <img src="src/resource/readme/task-handoff.png" alt="搜索框键盘导航的交接稿预览，列出要保留的快捷键、方向键支持进度和待处理的空列表，复核后可复制交接内容" width="560">
  </picture>
</p>

在 **Powertools → 设置 → 任务与对话** 中，可分别开关「多任务分析」「长时间等待提醒」「侧栏异常提示」「对话导出」和「AI 任务交接」。

## 日常操作

以下是 Windows 操作，文件都在 [`scripts/launchers/`](scripts/launchers/)，双击即可运行。Ubuntu 使用[原图标与状态命令](#2安装与核验)。

### 1、检查与修复连接

- `Get-DesktopPluginStatus.cmd` 查看连接、插件版本和自动挂载状态。
- `Repair-DesktopConnection.cmd` 修复普通启动的窗口。先结束任务并保存草稿，确认后客户端会退出并重开。

### 2、暂停、恢复与停止

- 打开 **Powertools → 设置 → 通用 → 启用 Powertools**。关闭后，同一安装下的桌面窗口暂停输入框增强、Git、统计、雷达和自动更新。侧栏仍可进入设置，保留手动检查和原有偏好。重新开启后按当前账号重新读取。CLI、自动挂载和源码监听设置保持不变。
- `Pause-DesktopPlugin.cmd` 暂时隐藏插件，保留连接。用 `Resume-DesktopPlugin.cmd` 恢复。
- `Stop-DesktopPlugin.cmd` 断开连接，保留客户端。重新连接需要完全退出后再启动。

### 3、管理自动挂载

用 `Enable-DesktopAutoFollow.cmd` 开启，或用 `Disable-DesktopAutoFollow.cmd` 关闭。两者均保留当前窗口和 ChatGPT 原有的自启设置。

Windows 更新客户端后，如果重启参数只有 `--codex-update-attempt=<UUID v4>`，助手会按普通启动检查连接。重开时不会重复传递更新标记。带有其他参数的更新启动仍会保留原窗口。

## 更新与移除

Ubuntu 请按 [Ubuntu 更新与卸载](#3ubuntu-更新与卸载) 操作。以下发行包、快捷方式和管理命令适用于 Windows。

### 1、检查与安装发行包

1. 在 **Powertools → 设置 → 关于** 查看当前版本，展开渠道菜单选择稳定版或测试版。桌面默认启动时检查，运行期间每 12 小时复查，识别到 Codex 升级时提前检查一次。关闭自动检查后仍可点 **检查更新**。发现新版后点 **现在更新**，核对版本、下载大小和影响范围，点 **确认下载并更新** 后才下载并校验安装包。
2. 点右上角的 **×** 仅关闭当前窗口的这次提醒。点 **稍后** 可将当前渠道中该版本的提醒和自动安装一起推迟 12 小时。仍可随时在 **Powertools → 设置 → 关于** 查看更新说明、检查更新或手动安装。同一渠道出现新版本后可以再次提醒。
3. **开发模式运行中** 表示正在使用本地源码。基础版本取自 `package.json`，可能与发行版本不同。检查更新时，若当前工作树的 Git 历史已包含该发行提交，桌面和 CLI 不再提示有新版本。无法核实提交时仍按版本号判断。需要改用发行包时，可在 **系统与维护** 手动下载并切换。切换后暂停源码热更新，保留分支和本地修改，可随时切回本地 `biyi`。
4. 正式渠道优先直读 GitHub 最新正式版清单。测试渠道比较正式版和 Beta，遇到 API 限流时改查项目的发布订阅源。更换渠道不会自动降级。桌面和 CLI 的自动检查按渠道共享 12 小时缓存，手动检查跳过结果缓存，仍遵守服务限流。原生 CLI 提示依赖已启用的底栏和宿主刷新，全屏面板也会检查一次。
5. **空闲时自动热更新** 默认关闭。使用发行包时，可在「关于」中授权当前渠道。所有窗口的已加载会话、后台任务、子代理和输入活动连续空闲 30 秒后，才会自动下载并校验明确兼容的同大版本更新。待批准、待输入、断连或状态不完整都会中断计时。下载或交接期间恢复操作会中止本次尝试，重新空闲后再计时。若校验或接管失败，同一份发行清单停止自动重试，可手动检查。切换渠道需重新授权，关闭自动检查会暂停并隐藏此选项。缺少适配声明的发行包需手动确认。
   1. 无需展开 Dot 的 **活动** 列表。插件会核对实时会话、已关联线程和待处理请求。首页只有预加载列表时，插件会通过客户端已有的只读查询复核进行中和需关注的任务。列表收起或切回普通对话不会清除已知的忙碌状态。任务仍在运行、等待处理或状态无法核实时，空闲计时归零，手动更新不受影响。
   2. 普通对话窗口最小化后，若 Dot 输入框和活动列表都已关闭，插件会通过客户端仍在使用的关联线程清单核实后台任务。离线、窗口冻结、清单无法刷新，或隐藏的 Dot 页面仍在运行时，插件会暂停空闲计时。重新联网或切换窗口可见状态后，需重新累计 30 秒。
   3. 本地源码继续使用 `biyi` 监听。开启桌面增强和自动检查后，可在 **Powertools → 设置 → 关于 → 空闲时自动热更新** 点 **检测空闲**，查看本次检测的整体状态和检测到的 Dot 状态。单次检测不计入连续空闲时间，也不会授权或安装更新。

```powershell
.\codex-pt.cmd update --status
.\codex-pt.cmd update --check
.\codex-pt.cmd update --channel dev
.\codex-pt.cmd update
```

依次为离线查看、只检查、改为测试渠道、查看并交互确认。安装确认默认拒绝。使用 `--channel main` 返回正式渠道。桌面和新 CLI 进程共用版本选择，已打开的终端会话不受影响。底栏和启动器的变更需要新进程。开发机用“系统与维护”或 `update --switch local`、`update --switch package` 在本机已有包和 `biyi` 之间切换，保留工作区文件和分支。维护者见 [Windows 发布说明](RELEASE.md)。

### 2、更新源码

在项目根目录打开 PowerShell，逐行执行。拉取失败时先处理 Git 提示。

```powershell
git pull --ff-only
npm.cmd ci --ignore-scripts
npm.cmd run update
```

只有 `git pull` 会下载仓库更新。`npm.cmd run update` 和双击 `scripts\launchers\Publish-LocalUpdate.cmd` 都只发布本地代码。用 `npm.cmd run status` 核对运行中的插件版本。

当前版本只加载分目录发布的插件，升级时请务必执行上面的本地发布命令。已连接的旧宿主会继续使用原运行目录，下次正常启动时会自动切换到 `.runtime/desktop-host`。日常启动请使用 `Start-DesktopPlugin.cmd`，旧调试端口启动器已移除。

从旧版升级时，如果已开启自动挂载，请在下次登录 Windows 前双击一次 [`Enable-DesktopAutoFollow.cmd`](scripts/launchers/Enable-DesktopAutoFollow.cmd)，更新登录项的脚本路径。自建的旧快捷方式请改指向 [`scripts/launchers/`](scripts/launchers/) 下的同用途脚本。启动器或宿主有改动时，等任务结束并保存草稿，从托盘完全退出后再启动。

### 3、管理本地热更新

后台监听和前台 `npm.cmd run watch` **仅在当前工作树的本地 `biyi` 分支自动热更新**。监听范围包括 `src` 下的插件源码、前端样式和模板，包含未提交的修改。检查通过后自动切换，失败时保留原版本。

桌面测试驱动放在 `tests/desktop`，使用临时项目副本、独立配置和空的 `CODEX_HOME`。不要把测试脚本临时写进正在监听的 `src`。仅限隔离试验的文件可加注释 `// @powertools-isolated-only`。发布器会拒绝带标记、引入测试依赖或包含已识别桌面自动化操作的快照，包括手动发布。监听状态 `isolated-source` 表示发现这类代码，`rejected` 表示当前源码与已拒绝版本相同。

Windows 守护进程持有客户端私有管道，独立的插件服务负责启动工作线程。用 `npm.cmd run status` 分别检查服务状态、会话绑定和恢复结果。

- 工作线程异常时，服务尝试在原连接上重建。同一已验收的本地版本短期内失败三次后，服务校验上一份不同内容的快照，确认没有安装切换或并发发布冲突后再回退。已回退的故障内容不会通过后台监听自动重发。
- 同一已验收版本连续失败三次且无法回退时，宿主停止重试这个版本，等待通过校验的修复版。插件服务重建后仍记得要避开的版本。尚未验收的工作线程连续失败三次，或一分钟内累计出现六次故障时会暂停。手动暂停后只能手动恢复。
- 插件服务异常退出后，守护进程最多连续重建两次。第三次连续退出或通信损坏时进入 `protected` 状态，保留客户端进程和管道句柄，插件停止工作。待任务完成并保存草稿后，从托盘正常退出，再从原图标启动。
- `.runtime/desktop-host/recovery.json` 记录最近一次工作线程恢复，`.runtime/desktop-host/failures.jsonl` 保存脱敏故障事件并限量轮换。已运行的旧宿主需要下次完整启动才会切换到守护进程架构。

#### 隔离验收

Windows 下请按需串行运行以下命令。测试使用临时目录，发现其他测试客户端或可用内存和系统提交额度不足时会中止。运行 `pwsh -NoProfile -File tests/desktop/private-check.ps1 -Mode coexist-lite -PreflightOnly` 可单独检查资源。

| 命令 | 验证范围 |
| --- | --- |
| `npm.cmd run test:coexist-lite` | 一个真实隔离目标及两组模拟进程记录，验证自动重开、守护进程、服务和插件绑定 |
| `npm.cmd run test:coexist` | 同时启动三个独立配置，检查另外两个真实客户端的进程身份和管道 |
| `npm.cmd run test:guardian` | 独立 Windows 桌面，关闭第二窗口，注入工作线程和服务退出，检查回退、草稿和保护状态 |
| `npm.cmd run test:recovery` | 在工作线程查询层注入失败，检查回退和后续热更新 |

自动跟随只排除符合测试目录、启动参数和进程归属条件的实例。多个普通客户端、未知配置、已开始交互的窗口仍受保护。

切到 `dev`、`main`、其他分支或分离 HEAD 时，监听暂停，客户端保留已接收的版本。无法确认分支时也会暂停。冷启动和运行中都不会加载尚未接收的自动版本。切回 `biyi` 后自动恢复。任何分支都可以运行 `npm.cmd run update` 或双击 `scripts\launchers\Publish-LocalUpdate.cmd` 手动检查并发布。

升级后，旧版已接收的版本仍可启动。旧版待接收的发布无法辨别来源，按自动版本处理。若启动时没有可用版本，请手动发布一次。已运行的旧宿主看不到新版监听产生的自动候选，仍能接收手动发布。新宿主的分支检查在下次正常启动后生效。

后台状态中的 `enabled` 表示监听开关，`branchAllowed` 表示当前工作树是否允许自动发布。`branch-paused` 表示因分支限制暂停，`check-failed` 表示类型检查或测试失败，`watch-error` 表示监听或发布过程出错。心跳文件短暂被占用时会重试，期间可能仍显示上次状态。`npm.cmd run watch:on` 只重新加载监听脚本，不替换运行中的宿主。

| 查看监听状态 | 关闭监听 | 恢复监听 |
| --- | --- | --- |
| `npm.cmd run watch:status` | `npm.cmd run watch:off` | `npm.cmd run watch:on` |

### 4、移动或卸载

使用新安装器时，在**实际安装目录**先执行 `.\install.ps1 -Uninstall -Plan`，确认并正常退出后运行 `.\install.ps1 -Uninstall -Apply`。只清理安装器登记且可核验的文件和注册，保留源码、个人设置和官方应用。托管目录留下重装标记。退回较低的正式版前，先用独立目录的可信安装器预检正式包，核对宿主兼容性和设置后再卸载测试版，按安装步骤重装。遇到冲突先保留原文件。

以下步骤仅用于原有手动部署的源码目录。

1. 如已开启自动挂载，双击 `scripts\launchers\Disable-DesktopAutoFollow.cmd` 移除登录项。
2. 在项目根目录运行 `npm.cmd run watch:off`。若另有前台监听，按 Ctrl+C 停止。已连接时双击 `scripts\launchers\Stop-DesktopPlugin.cmd` 断开连接。
3. 如另行注册了底栏，先执行 `.\codex-pt.cmd statusline disable`。**移动**后在新目录运行 `npm.cmd run watch:on` 恢复监听，按需重新开启自动挂载。移除插件时保留开发仓库。

## 常见问题

### 1、启动或连接失败怎么办？

- **Ubuntu 没有挂载**　先检查 `sh ./install.sh --desktop --status`。若 Node 路径或客户端版本变动，在本机源码目录重新执行 `sh ./install.sh --desktop --update --plan`，通过后再应用。预检不通过时保留原入口，不要删除登录文件。
- **Windows 无法核对启动别名或本地发布**　确认当前用户安装了商店版客户端，检查 `chatgpt-desktop.exe` 启动别名和 Node.js 版本，再运行 `npm.cmd run update`。
- **提示普通启动或通知打开了新实例**　等任务结束、保存草稿，从托盘完全退出所有 ChatGPT 实例，再按所选方式启动。只关窗口可能仍有后台进程。

### 2、已连接，为什么看不到指标？

- **只有额度**　打开已有本地记录的对话，或等首轮回复完成。匹配到会话和用量记录后才会显示对应指标。
- **没有图标**　切回有输入框的 Codex 对话，收起菜单并加宽窗口。若插件已暂停，按[日常操作](#日常操作)恢复。

### 3、哪些数据会联网？

- **本机统计**　插件通过私有管道连接客户端，在本机读取会话记录，不上传对话正文。用量概览只统计能确认属于当前工作空间和成员的记录。
- **账号额度**　优先使用客户端读数，必要时向官方服务查询。
- **版本检查**　请求项目的 GitHub 公开发行信息和 Windows 清单。手动确认或满足已授权的空闲更新条件后才下载 ZIP。检查不附带对话、项目路径和用户凭据。
- **公开预告**　默认从 [Codex Resets](https://codex-resets.com/) 同步，异常时使用 [Reset Beacon](https://resetbeacon.com/)。第三方请求不含账号、会话或额度信息。

### 4、如何排查更新失败？

发行包检查失败时，先看 **设置 → 关于** 的具体原因。GitHub 限流时按提示的本地时间重试。连接超时可检查网络和代理。清单、版本或安装包校验失败时保留当前版本，核对官方发布记录后再试。

运行 `npm.cmd run check` 查看类型检查和测试错误。运行 `npm.cmd run status` 查看 `update` 字段，`updated` 表示已切换，`kept` 表示保留原版，`rolled-back` 表示已回退，`incomplete` 表示发布文件不完整。更多命令见 [package.json](package.json)。

## 致谢

- 感谢 WhiteBr1ck 和 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 的贡献者。输入框的上下文圆环、速度表和配色规则改编自该项目的[原始实现](https://github.com/WhiteBr1ck/agy-powertools/blob/74a9856010c0d826a5d5f77bfba29b2582c54fb4/lib/native-ui.js#L8151-L8204)，用量概览也参考了它的用量统计方式。
- 感谢 [Codex Resets](https://codex-resets.com/) 提供公开的额度重置预告和历史记录，供重置雷达展示。

## 许可证

Codex Powertools 采用 [MIT 许可证](LICENSE)。改编部分保留原作者的版权声明。

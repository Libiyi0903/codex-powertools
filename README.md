# Codex Powertools

在 Windows 版 Codex 输入框旁查看**上下文、生成速度和剩余额度**，打开项目目录或切换 Git 分支。

[安装与启动](#安装与启动) · [功能图解](#功能图解) · [日常操作](#日常操作) · [更新与移除](#更新与移除) · [常见问题](#常见问题)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/overview-dark.png">
  <img src="assets/readme/overview.png" alt="输入框上方是 atlas 项目和 main 分支，批准按钮右侧依次显示上下文已用 53.5%、生成速度 48.0 tok/s 和剩余额度 88% / 74%">
</picture>

**免安装体验**　下载 [离线预览文件](docs/p5-preview.html) 并用浏览器打开，或在克隆后双击 `docs\p5-preview.html`。点击功能名称查看详情，用顶部菜单试用新会话、低额度和分支切换。预览和截图均使用模拟数据，不读取账号或操作本机仓库。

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

### 3. 首次启动并确认连接

1. 等所有任务结束，保存草稿，在 Windows 系统托盘中完全退出 ChatGPT。只关闭窗口可能仍有后台进程。
2. 在本机的 `codex-powertools` 文件夹中双击 **`P5-Start.cmd`**。客户端打开后，进入一条 Codex 对话。
3. 双击 **`P5-Status.cmd`**。看到 **“已连接，私有管道运行中”**，说明助手已经连上客户端。
4. 新会话只显示额度。发送第一条消息后，助手匹配本地会话记录，再根据实际数据显示 Git 栏、上下文和速度。

### 4. 跟随原图标启动（可选）

> [!WARNING]
> 启用自动跟随后，如果新开的普通窗口没有连接插件，助手会在 2.5 秒后复查。符合条件时，客户端会**无需确认退出并重开一次**。请等窗口稳定后再输入，以免丢失草稿。

双击 **`P5-Auto-On.cmd`** 启用。当前已打开的窗口会保留，下次从原图标启动即可。助手在 Windows 启动文件夹中添加自己的登录项，保留原厂自启设置和快捷方式。登录后它只等待客户端启动，不会主动打开 ChatGPT。

只想按需使用时，跳过这一步，以后用 `P5-Start.cmd` 启动。

## 功能图解

在上图的输入框底部，从**批准**按钮往右依次是上下文、速度和额度。三个指标等距排列，右侧为模型选择和发送按钮留出空间。点击任一指标即可查看详情。

### 上下文用量与生成速度

- **点击圆环 `53.5%`**，查看最近一次请求用了多少上下文、还能容纳多少 Token，以及对话、工具结果等内容的估算占比。图中上限为 258,400 Token，还可用 120,156。
- **点击速度表 `48.0 tok/s`**，对比最近一次有效速度、会话平均值和峰值。把鼠标移到曲线上，或聚焦后按 ← / →，可逐段查看最近 16 个回复片段的速度和缓存命中率。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/context-dark.png">
    <img src="assets/readme/context.png" alt="上下文用量 53.5%，按对话、工具结果等分类，并列出最近一次请求的缓存命中率" width="354" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/speed-dark.png">
    <img src="assets/readme/speed.png" alt="会话统计面板，最近有效速度约 48 tok/s，图表对比 16 个回复片段的速度和缓存" width="354" align="top">
  </picture>
</p>

按 Esc、再次点击图标或点击浮窗外部都可以关闭详情。

速度按回复片段估算。**首字等待**从记录用户消息算到首段回复开始，**首 Token 耗时**来自客户端记录，两者可能不同。点击浮窗底部的“统计口径”可查看计算方式。

### 剩余额度与重置时间

点击 **`88% / 74%`** 打开额度详情。外环和左侧数字表示 **5 小时剩余 88%**，内环和右侧数字表示 **本周剩余 74%**。这里只显示账号实际返回的周期，只有一档时显示单环。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/quota-dark.png">
    <img src="assets/readme/quota.png" alt="额度充足时，5 小时剩余 88%，本周剩余 74%，下方显示重置时间和刷新按钮" width="354" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/low-dark.png">
    <img src="assets/readme/low.png" alt="低额度提醒，5 小时剩余 0%，本周剩余 9%，两项都标红" width="354" align="top">
  </picture>
</p>

- **看重置时间**　每档单独显示本地重置时间和倒计时。余量降到 10% 或以下时，该档数字变红。
- **看本周进度**　“7 天匀速参考”的竖线表示本周还剩多少时间。第一张图中还剩 34% 的时间和 74% 的额度，额度比匀速参考多 40 个百分点。
- **手动刷新**　点击右下角“刷新额度”重新查询。刷新期间保留同一账号未到期的读数。切换账号时清空旧值，核验新账号后再显示。

### 工作目录与 Git 分支

1. 点击输入框上方的文件夹名，例如 `atlas`，在资源管理器中打开当前工作目录。普通目录只显示文件夹。发现多个仓库时，先选择要操作的仓库。
2. 点击分支名 `main`，按分支名或工作树路径搜索。带锁的分支已被其他工作树占用，可以查看占用路径。
3. 选中目标分支，例如 `feature/search`。核对仓库路径和切换方向，在 **45 秒内**点击“确认切换”。按 Esc 或点击“取消”即可放弃。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/branches-dark.png">
    <img src="assets/readme/branches.png" alt="本地分支搜索，当前为 main，docs/quickstart 被另一工作树占用" width="354" align="top">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/confirm-dark.png">
    <img src="assets/readme/confirm.png" alt="确认切换分支，核对 atlas 仓库从 main 切换到 feature/search" width="354" align="top">
  </picture>
</p>

切换会更新工作区文件。只有任务已结束、工作区干净、目标分支可用时才能切换。点击确认后助手会再次检查，条件不满足时仍可查看分支。助手不会自动暂存、提交、贮藏改动或操作远端。

<details>
<summary>查看新会话和窄窗口下的布局</summary>

新会话尚未产生上下文和速度数据，额度会直接显示在“批准”按钮右侧。

![新会话的批准与模型选择按钮之间只有额度双环](docs/p5-draft.png)

窗口变窄或模型选择器变宽时，助手会先缩小间距，再收起数字，保留可点击的图标。空间仍然不足时，指标会暂时隐藏。加宽窗口或收起遮挡输入框的菜单即可恢复。

![窄窗口深色布局，底栏依次保留上下文、速度和额度图标](docs/p5-small.png)

</details>

## 日常操作

下面的文件都在本机项目根目录中，双击即可运行。

| 目的 | 双击文件 | 结果 |
| --- | --- | --- |
| 手动启动 | `P5-Start.cmd` | 从完全退出的状态启动客户端并连接插件。已有普通窗口时会保留并提示。 |
| 检查连接 | `P5-Status.cmd` | 查看插件版本、连接状态、可见窗口数和自动跟随状态。 |
| 修复普通窗口 | `P5-Repair.cmd` | **先保存草稿并等任务结束。** 助手等待 8 秒复查，确认后退出并重开客户端，90 秒未确认则取消。 |
| 隐藏或恢复插件 | `P5-Pause.cmd` / `P5-Resume.cmd` | 保留连接，随时恢复，无需重启。 |
| 开启或关闭自动跟随 | `P5-Auto-On.cmd` / `P5-Auto-Off.cmd` | 管理后续启动行为，保留当前窗口和已有连接。 |
| 结束本次连接 | `P5-Stop.cmd` | 移除控件并断开连接，客户端保持打开。下次完整启动时才能重新连接。 |

## 更新与移除

**更新到 GitHub 最新版**　在项目根目录打开 PowerShell，逐行运行以下命令。如果拉取失败，先处理 Git 提示。

```powershell
git pull --ff-only
npm.cmd ci --ignore-scripts
npm.cmd run update
```

`git pull` 下载新代码。`npm.cmd run update` 和双击 `P1-Update.cmd` 都只检查并发布本地代码。指标、额度和 Git 栏支持热更新，可用 `P5-Status.cmd` 核对插件版本和更新结果。启动脚本或管道宿主的改动需要下次完整启动才会加载。

**移动或卸载**　先运行 `P5-Auto-Off.cmd` 移除登录项，再运行 `P5-Stop.cmd` 断开当前连接。若启用了 `npm.cmd run watch`，请按 Ctrl+C 停止监听。

- 移动项目后，如需自动跟随，在新位置重新运行 `P5-Auto-On.cmd`。
- 卸载时，确认已备份自己的改动，再删除项目文件夹。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 提示无法核对商店启动别名或本地发布 | 确认已安装当前用户的商店版客户端，检查 `chatgpt-desktop.exe` 启动别名和 Node.js 版本，再运行 `npm.cmd run update`。 |
| 提示“当前 ChatGPT 已普通启动，没有挂载插件” | 保存草稿，等任务结束后从文件资源管理器双击 `P5-Repair.cmd`，或从托盘完全退出后用 `P5-Start.cmd` 打开。 |
| 已连接但只看到额度 | 新会话属于正常情况。已有对话请等本地记录匹配，并在有可计时的回复后检查速度。 |
| 已连接但所有图标都不见了 | 切回有输入框的 Codex 对话，收起菜单、加宽窗口。若状态显示已暂停，运行 `P5-Resume.cmd`。 |
| 运行 `P5-Stop.cmd` 后无法恢复 | `P5-Resume.cmd` 仅用于暂停后恢复。停止会断开管道，请完全退出客户端后再次启动。 |

<details>
<summary>连接方式与数据范围</summary>

P5 通过 `--remote-debugging-pipe` 和继承管道访问桌面页面，不为插件开放网络调试端口。只在信任的项目目录中运行脚本。旧版 `P1-Start.cmd` 仅供兼容性测试，使用本机随机调试端口，其他本机进程可能访问。完全退出该实例后端口才会关闭。

助手只为匹配的会话读取本地记录，在内存中估算分类，不保存正文副本或上传会话内容。额度优先跟随已核验的客户端读数，必要时通过 Codex App Server 向官方服务查询。离线预览只使用模拟数据。

</details>

<details>
<summary>开发、测试与状态诊断</summary>

| 命令 | 用途 |
| --- | --- |
| `npm.cmd run check` | 运行 TypeScript 检查和自动化测试。 |
| `npm.cmd run preview` | 重新生成 P4 与 P5 离线预览。 |
| `npm.cmd run watch` | 监听本项目 `src` 目录，检查通过后发布本地版本。按 Ctrl+C 停止。 |
| `npm.cmd run status` | 输出 JSON。查看 `phase`、已绑定窗口数 `bound`、仅显示额度的窗口数 `quotaOnly` 和最近一次更新结果 `update`。 |
| `npm.cmd run check:metrics` / `npm.cmd run check:git` | 在含有 `CODEX_THREAD_ID` 的 Codex 会话终端中核对统计或 Git 状态。 |
| `npm.cmd run check:quota` | 联网查询当前账号的额度周期和剩余比例，输出省略账号与原始响应。 |

热更新结果中，`updated` 表示已切换，`rolled-back` 表示已回退，`kept` 表示保留原版本，`incomplete` 表示发布文件不完整。

启动器、自动跟随和登录项测试分别使用 `npm.cmd run test:launcher`、`npm.cmd run test:follow`、`npm.cmd run test:login`。隔离桌面测试需要 PowerShell 7.4 以上，会临时打开独立空配置的客户端。完整命令见 [package.json](package.json)。

</details>

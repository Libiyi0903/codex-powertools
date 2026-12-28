# Windows 与 Ubuntu 桌面及 CLI 发布

[双平台发布工作流](.github/workflows/windows-release.yml)面向 `Libiyi0903/codex-powertools` 的 Windows x64 和 Ubuntu x64。两个平台使用同一提交和标签，分别打包、核对摘要和确认兼容范围。用户在自己的设备上选择更新渠道并授权安装。

| 操作 | 对外结果 |
| --- | --- |
| 在 `biyi` 保存、提交或同步同名分支 | 不触发发行工作流。推送的提交历史会公开 |
| 将已审查的候选提交推到 `dev` | 自动验证并发布带有预发布标记的 Beta |
| 普通推送或合并到 `main` | 不会发正式版 |
| 在 `main` 手动指定已实测的 Beta 和正式版本 | 核对候选和回归结果，只允许快进到该提交，分别复用两个平台的 Beta ZIP |

## 首次启用

1. **首次发 Beta 前**，按独立授权把同一份工作流、受信的 `scripts/release/` 和依赖准备到默认分支 `main`。普通 `main` 推送不发布。后续若候选新增或修改 `.github/workflows/` 中的文件，也先审核并同步这些流程定义到 `main`，再送测。根据 [GitHub 发布接口限制](https://docs.github.com/en/rest/releases/releases#create-a-release)，内置令牌无法在引入此类差异的提交上创建 Release。预检会提前报告差异。GitHub 还要求[手动触发的工作流位于默认分支](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)。
2. 保护 `main`、`dev`、版本标签和工作流文件。默认发布者是仓库所有者。需要更换时，在 GitHub 仓库的 Actions Variables 设置 `RELEASE_PUBLISHER` 为受权用户登录名。发起者和重跑者都要符合该条件。
3. 计划与回归任务仅用读权限。发布任务使用 GitHub 提供的临时令牌，要求内容写入和 Actions 读取权限。若分支规则禁止机器人快进，按仓库现有审批流程推进同一提交后再执行。不要绕过保护规则，不把维护者令牌打进安装包。

## 测试版

首次准备好发布流程后，保证 `main` 和候选 `dev` 共享这次基线提交，正式发布时才可快进。相同基础版本的多个 Beta 只能有一个转正。其他候选若需继续发布，须用下一版本的新 Beta 重新验收。

推送 `dev` 前先核对提交范围、记录变更说明和本机结果。工作流使用触发提交的首行提交说明作为更新摘要。流水线会排队执行，执行期间若 `dev` 已推进，较旧的候选会被拦截。

当 `package.json` 版本高于已发布的最高正式版本时，工作流直接以该版本为目标。例如从 `0.5.2` 升至 `0.6.0`，运行编号 8 生成 `v0.6.0-beta.8`。源码版本与最高正式版相同或更低时，工作流将最高正式版的补丁号加一。尚无正式版时，沿用源码版本的下一个补丁号。同一提交重试使用原来的版本号。

在 Windows 的独立工作目录运行类型检查、单元与集成回归、启动跟随策略和登录项隔离用例，并对本机用量汇总与终端渲染进行性能检查。固定模拟数据分别覆盖一万条响应和一千次宽窄屏底栏渲染，预热后各取七次中位数，初版上限分别为 250 和 500 毫秒。可在本地单独执行以下离线检查。

```powershell
node --test tests/unit/release-ci.test.ts tests/integration/release-ci.test.ts
node scripts/release/performance.ts
```

Ubuntu 22.04 的只读任务会验证原图标安装器、CLI 和接收器。另用解压后的 Ubuntu 包运行安装器预检所用的工作进程，使用临时目录和模拟空窗口。以下离线检查无需启动桌面客户端。

```sh
python3 -I -B -m unittest discover -s tests/linux
node --test tests/integration/linux-install.test.ts tests/integration/linux-session.test.ts tests/integration/release-ci.test.ts
```

两个任务均从干净提交筛选运行文件，使用确定性 ZIP，并调用实际安装器验证目录、大小和 CRC。发布任务重新核对两个摘要，将四个文件上传到 GitHub 草稿，回读验证后才公开。

- `powertools-win32-x64.zip` 包含 Windows 运行文件、安装脚本和许可文件。排除开发依赖、用户配置、诊断工具和发布脚本。
- `powertools-linux-x64.zip` 包含 Ubuntu 运行文件、`install.sh`、桌面与 CLI 安装器和许可文件。开发配对与用户配置留在本机。
- `powertools-win32-x64.json` 和 `powertools-linux-x64.json` 分别记录版本、渠道、提交、平台、组件、字节数、SHA-256 和更新摘要。正式版与测试版使用各自的外置清单，同一平台的程序文件保持一致。直接解压安装时，源码中的版本号沿用仓库基础版本。

### 可选的热更新适配声明

只有完成相应平台的兼容验收后，才在候选提交内提供 `scripts/release/windows-compatibility.json` 或 `scripts/release/linux-compatibility.json`。顶层 `sha256` 填写该平台已验收 ZIP 的 64 位小写摘要，`compatibility` 中填写实测的四段式客户端版本上下界 `codexMin`、`codexMax`，正整数宿主协议上下界 `hostProtocolMin`、`hostProtocolMax`，以及布尔值 `hotUpdate`。当前宿主协议为 1。声明文件不随 ZIP 分发。两个平台独立验收，Ubuntu 以接收器核实的客户端版本为准。

只有摘要一致的声明才会进入发行清单。Beta 转正式时，工作流从指定提交重新读取并核对声明。缺失或摘要不匹配时不声明自动热更新能力。发布者声明不能代替客户端的全会话空闲验证和用户授权。未验证的客户端保留手动确认。

在目标 Windows 客户端运行 `pwsh -NoProfile -File tests/desktop/private-check.ps1 -Mode activity`。该检查使用临时配置、回环模拟服务、本地构建的测试包和合成的设置入口与草稿。核对后台任务阻塞、输入重置、连续空闲 30 秒、一次下载、替换后入口唯一、草稿保留、原窗口保留及临时目录清理。随后在实际候选上验证原生窗口、分栏、远程连接、子代理与审批，分别记录结果。隔离测试构造的版本号和适配范围只用于测试。

## 用户验收与正式发布

验收时记录 Beta 标签、提交、两个平台各自的 ZIP 摘要和实际载入的版本。分别验证原图标挂载、桌面交互、CLI 底栏及分支显示、来源统计和更新确认，再选择以下任一入口。两个入口都要求明确指定已验收版本。缺少 Ubuntu 资产的旧 Beta 需要重新生成双平台候选并验收。

**GitHub 网页。** 打开 [Actions → Windows 与 Ubuntu · Beta 与正式发布](https://github.com/Libiyi0903/codex-powertools/actions/workflows/windows-release.yml)，选择 Run workflow 和 `main`，填写 Beta 标签与对应正式版本，勾选验收确认，提交。

**Codex 或维护者终端。** 得到具体版本的发布授权后，用已登录且有[工作流调度权限](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)的维护者会话执行。脚本从环境变量 `GH_TOKEN` 读取凭据。不要在命令、仓库或聊天里粘贴令牌。下面仅为示例，会触发真实发布。

```powershell
node scripts/release/dispatch.ts v0.5.1-beta.7 0.5.1 --confirm
```

提交请求后回读工作流结果。验证成功需同时满足以下条件。

- 指定 Beta 的签出提交与发布标签一致，能核实当初由 `dev` 推送触发的成功工作流。
- 该提交仍在 `dev` 历史中，`main` 可快进到此提交或已位于此提交。后续 Beta 不会替代输入版本。
- 两个平台的回归任务重新打包的摘要与各自原 Beta 一致。发布任务从独立目录核验并复用原 ZIP。核对正式标签、`main`、清单和下载包一致，正式版不带预发布标记。

## 异常处理

同一正式版本和同一摘要可安全重试。已有版本对应不同提交或文件时，流程会停止。若 `main` 已有额外修复且无法快进，先将修复带回开发流程，重新发 Beta 并验收。若上传中断，先检查草稿。已有完整文件会经校验后复用。损坏的同名资产不会自动覆盖，需维护者核查后处理。只有最终回读成功才记录发布通过。

两个平台的桌面实机体验、登录状态、实际 GitHub 权限、在线上传和终端交互仍需单独验收。离线测试使用模拟服务，不执行远端操作。

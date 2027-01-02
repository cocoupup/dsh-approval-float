# dsh-approval-float

> Windows 审批提示与任务完成快捷回复 —— DeepSeek Harness 0.4.0-rc.1 / 0.4.0-rc.2 的纯插件实现。

当前版本 `0.6.0` · Windows 10/11 · 只需要安装插件，不修改 DSH 的 `app.asar`

![审批通知](docs/screenshots/card-approval.png)

当会话请求权限，而 DSH 主窗不在前台时，插件用一条 Windows 原生通知显示审批请求；直接点通知上的 **允许 / 本会话允许 / 拒绝**，答案会送回原会话。

当 Agent 用 `ask_user_question` 向用户提问、需要选择一个选项时，插件同样用 Windows 原生通知显示问题和选项；点通知上的选项按钮即可直接作答并送回原会话。多选、多题、计划评审等通知按钮承载不了的提问，会显示一条提示通知，点“打开 DSH 回答”回到窗口内的原生提问卡片作答。

任务完成通知带有快捷回复输入框，可以在桌面通知里直接续话，不需要切回 DSH。

![任务完成通知](docs/screenshots/card-completion.png)

全屏看图或浏览网页时，通知仍会出现在右下角：

![全屏下的审批通知](docs/screenshots/fullscreen-approval.png)

![全屏下的任务完成通知](docs/screenshots/fullscreen-completion.png)

## 功能

### 审批请求

- 主窗前端处于前台、可见且用户未空闲时，交还 DSH 窗口内的原生审批。
- 主窗失焦、最小化、隐藏，或用户空闲达到 180 秒时，改为显示一条 Windows 通知。
- 通知提供三个操作：**允许**、**本会话允许**、**拒绝**。
- “本会话允许”按会话 ID 与权限指纹记忆。指纹取请求理由第一个冒号前的稳定子句，只覆盖同一权限目标。
- 请求被中止时立即撤回通知；外部客户端先完成审批时通过中止信号撤回。
- 通知无法显示或发生错误时，交还 DSH 原生审批，不会丢请求。

### 需要选择的问题（提问）

- 监听 DSH 的 `user-questions/request` 通道（与审批通道独立），主窗前台、可见且未空闲时仍交还 DSH 窗口内的原生提问卡片。
- 主窗失焦、最小化、隐藏，或用户空闲达到 180 秒时：
  - 单个问题、单选、带 1–4 个选项：通知直接显示问题和这些选项（最多 4 个按钮），点哪个就把哪个选项作为答案送回原会话。答案值去掉选项末尾的 `(Recommended)` / `（推荐）` 后缀，与内置卡片提交的值一致；如果另一个选项本身就叫这个名字，则保留原标签。
  - 多选、多个问题、没有选项的纯文本提问、计划评审（`plan-review`）和 CUA 授权（`approval`）这类意图提问：显示一条提示通知，点按钮或正文打开 DSH 对应的会话，由原生卡片完成作答；原生卡片结算后提示通知自动撤回。
- 点通知正文（或提示通知的按钮）会打开对应会话，并尽力把 DSH 主窗恢复到前台。
- 提问被中止或超时后立即撤回对应通知。
- 通知无法显示或发生错误时，交还 DSH 原生提问卡片，不会卡住请求。

### 任务完成

- 根会话从运行态结束为完成态时显示任务完成通知；子会话结束不提示。
- 通知带输入框，输入内容并点击“发送”后，通过 `session.prompt([{ type: 'text', text }], 'queue')` 发回原会话。
- 点击通知正文会切到完成的会话，并尽力把 DSH 主窗恢复到前台。
- 发送或点击正文后，通知会从桌面与通知历史撤回。

### 全屏 / 勿扰

发通知的同一次 PowerShell 调用内查询 `SHQueryUserNotificationState`（不再单独启动查询进程）：

- 正常状态使用持久 `reminder` 场景。
- 全屏、演示、勿扰等抑制状态在 Windows 11 22H2+ 使用 `urgent`，Windows 10 / 更早版本使用 `alarm`。
- 查询失败安全回落 `reminder`。
- 独占全屏 DirectX 游戏下 Windows 本身不画通知横幅，任何通知都受此系统限制。

### 弹出延迟

- 主窗失焦或隐藏时不做空闲时间查询，直接显示通知；仅主窗前台且可见时才查询空闲时间（用于 180 秒判定）。
- 通知场景查询与发通知合并在同一次 PowerShell 调用中。
- 开发机实测（Windows 11 Build 26300）：后台审批通知约 0.43 秒，任务完成通知约 0.41 秒；主窗前台但空闲达到 180 秒的审批路径约 0.76 秒（含一次空闲查询）。首次注册 activator 或杀毒软件扫描时，首次通知会更慢。

## 架构：一个纯插件，Host + Client 两半边

| 半边 | 文件 | 职责 |
| --- | --- | --- |
| Host | `lib/index.js`、`lib/service.js`、`lib/routes.js`、`lib/approval-card.js` | 在 DSH 宿主进程内运行；管理通知任务、参数校验、任务归属与取消；注册仅回环可用的同源路由 `/dsh-approval-float/*` |
| Host 原生层 | `files/lib/win-approval-toast.js`、`.ps1`、`.cpp` | 用 PowerShell / WinRT 发送与撤回 Windows 通知；发通知的同一次调用内查询 QUNS 并选择通知场景；用 HKCU 协议处理器 / COM activator 接收按钮和输入框回传 |
| Client | `lib/client.js` | 监听 `approval/request` 与 `user-questions/request`，判断窗口状态，执行会话级授权，发起通知并处理提问作答、任务完成通知 |

不需要桌面壳桥接，不修改 Electron 的 `main.js` / `preload-app.cjs`，不需要给 `resources/app.asar` 打补丁。

## 安装

环境要求：

- Windows 10 / 11。
- DeepSeek Harness `0.4.0-rc.1` / `0.4.0-rc.2`（`engines.dsh` 为 `^0.4.0-rc.1`）。
- 系统自带的 Windows PowerShell 5.1、`wscript.exe`、`reg.exe`。
- 首次显示通知时会注册原生 activator；这一步会自动用 MSVC 编译 `win-approval-toast-activator.cpp`，需要本机有 Visual Studio Build Tools 的 C++ 工具链。编译失败或缺少工具链时通知不可用，审批自动回退到窗口内原生流程。

安装方式：

1. 在 DSH 的插件管理器中添加本仓库目录，或在插件市场安装 `dsh-approval-float`。
2. 确认插件行 `dsh-approval-float` 为启用状态；如果没有自动生效，重启 DSH。
3. 不需要安装任何宿主补丁，也不要修改 DSH 安装目录里的文件。

安装后没有需要填写的配置项。空闲阈值固定为 180 秒。

## 验证

1. 让一个会话发起审批请求，然后把 DSH 窗口点到后台。
2. 右下角应出现 Windows 通知，包含“允许 / 本会话允许 / 拒绝”。点击后原请求继续。
3. 让 Agent 调用 `ask_user_question` 提一个带选项的问题，把 DSH 窗口点到后台；右下角应出现带选项按钮的通知，点击某一项后 Agent 收到该答案。
4. 让一个主会话运行到结束，切到其他窗口，应出现带回复输入框的任务完成通知。

开发时可手动调用：`__dshApprovalFloat.demo()` 显示一条审批通知，`__dshApprovalFloat.question()` 显示一条选项提问通知，`__dshApprovalFloat.notice()` 显示一条任务完成通知。

## 本地文件、注册表与隐私

插件不发起外部网络请求。Host 路由只监听 DSH 本机 Web 服务，要求 DSH 的已认证同源会话。

会在本机创建以下内容：

- `%LOCALAPPDATA%\dsh-approval-float\`：`win-approval-toast-activator.exe`、`approval-handler.vbs`、`actions\` 动作通道、编译缓存与 `diagnostics.log`。
- 注册表 `HKCU\Software\Classes\dsh-approval-float`：通知点击使用的协议处理器。
- 注册表 `HKCU\Software\Classes\AppUserModelId\dsh-approval-float`：通知使用的独立 AUMID 与图标。
- 注册表 `HKCU\Software\Classes\CLSID\{C4A9E1D7-6F28-4B53-8A91-3E7D0B5C2F64}`：任务完成输入框需要的 COM activator。

审批理由、快捷回复文本和会话路径只在本机 DSH、插件与 Windows 通知系统之间传递；快捷回复文本可能短暂写入 `actions\` 目录后由 Host 读取并删除。插件不读取凭据。

## 卸载

在 DSH 的插件管理中移除 `dsh-approval-float`，或执行 `dsh plugin remove dsh-approval-float`。

可选清理：

```powershell
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\dsh-approval-float"
reg delete "HKCU\Software\Classes\dsh-approval-float" /f
reg delete "HKCU\Software\Classes\AppUserModelId\dsh-approval-float" /f
reg delete "HKCU\Software\Classes\CLSID\{C4A9E1D7-6F28-4B53-8A91-3E7D0B5C2F64}" /f
```

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| `0.4.0-rc.1` | 已验证：插件可安装并激活，Host 路由注册成功，原生 Toast 的发送 / 快捷回复回传 / 撤回探针通过 |
| `0.4.0-rc.2` | 已验证（2026-12-30）：插件为 active，Host 路由鉴权正常；升级后任务完成通知实机发送 / 撤回成功，离线回归通过 |
| `0.2.2-rc.5` 及更早版本 | 不支持 0.5.x；旧版需要宿主补丁，请使用历史版本 `0.4.1` |

## 已知限制

- 独占全屏 DirectX 游戏下不显示横幅，属于 Windows 通知系统行为。
- 通过通知正文恢复 DSH 主窗是尽力而为（Win32 `ShowWindowAsync` / `SetForegroundWindow`）；Windows 的前台锁可能阻止抢焦点，但会话切换仍会在 DSH 内完成。
- 首次通知注册依赖本机 MSVC 工具链。
- 通知按钮只能直接回答“单题、单选、1–4 个选项”的提问；其余提问只弹提示通知并回到窗口内的原生卡片作答。
- 通知上的选项文字超过 40 个字符时会被截断显示（只影响通知上的显示，提交的答案仍是完整选项值）。
- 旧版本 `0.4.1` 使用 `app.asar` 宿主补丁并只支持 DSH `0.2.2-rc.5`；从 `0.5.0` 起不再使用宿主补丁。

## License

MIT。详见 [LICENSE](LICENSE)。

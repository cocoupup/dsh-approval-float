# dsh-approval-float

> DSH 桌面审批浮窗 —— 主窗不在前台时，替 DeepSeek Harness 在 Windows 桌面弹审批卡和任务完成卡；全屏与勿扰之下横幅照常弹出。

版本 `0.4.0` · Windows 桌面端 · 一个插件 + 一个宿主补丁，两部分缺一不可

![审批卡](docs/screenshots/card-approval.png)

当会话请求权限（跑命令、写文件、动工作区外的东西）而主窗不在前台时，一张浮卡直接盖在你正在做的事上面；你点一下，结果原路送回会话，会话继续跑，不用切回去点"允许"。

任务完成卡（带快捷回复输入框）：

![任务完成卡](docs/screenshots/card-completion.png)

真实使用中的完整桌面效果（全屏浏览别的页面时，横幅照常出现在右下角）：

**命令审批横幅**（允许 / 本会话允许 / 拒绝，直接在横幅上点）：

![全屏下的命令审批横幅](docs/screenshots/fullscreen-approval.png)

**任务完成横幅**（带快捷回复输入框，在横幅里就能续话）：

![全屏下的任务完成横幅](docs/screenshots/fullscreen-completion.png)

## 插件在做什么（`lib/`）

插件是常驻在 DSH 会话前端（web client bundle）里的一小段逻辑，站在审批请求的**第一顺位**上。它自己不画任何 UI——UI 全部来自宿主补丁注入的 `window.dshDesktop.cards` 桥接 API。具体职责：

**审批请求接管（`approval/request`）**

DSH 内置的审批应答器在网关事件键上注册的是**追加型**监听，插件永远排不进它后面。插件因此在同一个键上以 **prepend（前置）** 方式抢先注册，让自己的浮卡成为权威应答者；前置失败或环境没有桥接（web 构建、测试）时，内置的窗口内审批卡自动接手，请求永远不会丢。

**状态判定**

每个审批请求进来时，先查宿主的桌面上下文（焦点 / 最小化 / 可见性 / 系统空闲秒数）：

- 主窗聚焦、可见、你活跃 → **放行给 DSH 原生流程**（插件完全不介入）。
- 否则 → 弹浮卡/Toast，由你在桌面上直接作答。

**三键审批 + 会话级授权记忆**

浮卡上三个按钮：

- **允许**（`allow`）：本次放行。
- **本会话允许**（`allow-session`）：把该请求的**权限指纹**记入本会话的授权表。指纹取 `request.reason` 第一个冒号前的稳定子句（例如 `escalate sandbox to danger-full-access`），而不是完整句子——因为模型每次尝试都会写不同的理由，按整句记忆按钮永远无效。同类请求后续直接放行，不再弹卡。
- **拒绝**（`reject`）：回绝本次。

授权表按**会话 ID** 隔离：你在 A 会话点的"本会话允许"不会波及 B 会话。

**中断与撤回联动**

工具调用在弹卡期间被中止（`request.signal` abort）时，插件立即调用宿主的 `cancelToast` 撤回桌面横幅并结算请求——不会留一张点给"已经死掉的请求"的卡。外部客户端（比如你在手机上）先把审批答掉时，桌面横幅同样在 300ms 级别内同步撤回。

**任务完成卡（`task-finished`）**

订阅会话状态流，主会话从 running → 结束的跳变触发完成卡（**子会话/子代理结束不提示**，避免刷屏）。卡上带快捷回复输入框：

- 输入文字点"发送" → 插件通过原会话的会话服务把你的话**直接送回那个会话**（`session.prompt` 队列模式），等于在桌面卡片上远程"续话"。
- 点开按钮 → 在 DSH 主窗打开该会话。

**可观测性**

插件全程上报诊断事件（`diagnostic`），并维护一组计数器：请求数、授权命中数、弹卡数、回落原生数、Toast 不可用数、任务回复数——排查"为什么没弹卡"时有据可查。

**宿主补丁在做什么（`patches/` + `files/`）**

上面这一切的 UI 与通道全部由宿主补丁提供：`DesktopApprovalCard` 浮卡窗口（按显示器工作区定位、感知焦点与空闲）、`DesktopApprovalToast` 原生 Windows 通知（QUNS 场景选择：`urgent`/`alarm`/`reminder`）、COM activator（Toast 点击回调回传桌面壳）、preload 桥（`cards.context/ask/toast/toastNotice/diagnostic/cancelToast/notice/settle` 八个方法）。

## 实际使用方式

1. 照常在 DeepSeek Harness 里和 AI 会话干活。
2. 会话请求审批时，插件检查你的窗口状态：
   - 主窗**在前台** → 审批照旧出现在**会话 UI 内**（原生行为，插件不介入）。
   - 主窗**失焦 / 最小化 / 隐藏**，或你**空闲 ≥ 180 秒** → **浮卡**弹出，盖在当前窗口上。
   - Toast 不可用时自动回落原生审批，不会丢请求。
3. 点一个按钮——答案回传会话，会话继续跑。**"本会话允许"**按会话 ID + 权限指纹记录，只覆盖同一权限目标，同类请求不再打断你。
4. 后台任务结束时，**完成卡**给出快捷回复输入框（如"继续"），不用切窗口；仅主会话触发，子会话结束不提示。
5. 外部客户端（如其他设备）先完成审批时，桌面横幅 300ms 级别内同步撤回。

## 两部分：插件 + 宿主补丁

这个项目由两部分组成，**都要装**：

| 部分 | 角色 | 装在哪 |
|---|---|---|
| **插件 `dsh-approval-float`**（本仓库 `lib/` + `cordis.patch.yml`） | 决定*何时*弹卡：监听审批请求、窗口状态、空闲检测、grants 记忆 | `%USERPROFILE%\.dsh\profiles\desktop\plugins\dsh-approval-float\` |
| **宿主补丁**（本仓库 `patches/` + `files/`） | 让弹卡*成为可能*：给 DSH 桌面壳加 `window.dshDesktop.cards` API 与 Toast 管线 | DSH 安装目录 `resources\app\` |

官方原版 DSH 桌面壳没有 `cards` 桥接 API——只装插件会**静默失效**（安装成功但弹不出来）。

## 安装

### 第一步：装插件

```powershell
# 在 DSH 插件目录解压本仓库后：
dsh plugin install ./dsh-approval-float
```

安装后重启 DSH。日志出现 `Approval Float 0.4.0 ready (single Windows popup)` 即加载成功（此时若未装宿主补丁，弹卡不工作，属预期）。

### 第二步：装宿主补丁

前置要求：Windows、DeepSeek Harness 桌面版 **0.2.2-rc.5**、PATH 里有 `git`、activator 需要一套 C++ 编译工具链（Visual Studio/Build Tools 的 MSVC）——缺了会在第一次弹 Toast 时自动编译（约 60 秒内，仅一次）。

```powershell
# 1. 找到桌面壳目录：<安装目录>\resources\app（解包布局）。补丁目标：
#    lib/main.js 和 lib/preload-app.cjs

# 2. 备份这两个文件
copy resources\app\lib\main.js resources\app\lib\main.js.orig
copy resources\app\lib\preload-app.cjs resources\app\lib\preload-app.cjs.orig

# 3. 打补丁（仓库与目标文件均为 LF；需禁用 autocrlf）
#    在 resources\app 目录内执行（补丁内的路径是 lib/main.js、lib/preload-app.cjs）：
git -c core.autocrlf=false apply <补丁目录>\patches\0001-approval-cards-toast-main.patch
git -c core.autocrlf=false apply <补丁目录>\patches\0002-approval-cards-preload.patch

# 4. 复制新增文件
copy <补丁目录>\files\lib\* resources\app\lib\
copy <补丁目录>\files\renderer\* resources\app\renderer\

# 5. 重启 DSH
```

### 让 AI 替你装

如果你已经在用带 AI 会话的 DSH，把这段直接粘进会话里：

```text
请帮我安装 dsh-approval-float 桌面审批浮窗（插件 + 宿主补丁两部分）。步骤：

1. 从 https://github.com/<you>/dsh-approval-float 下载仓库（或解压我给你的 zip）到临时目录。
2. 装插件：把仓库 lib/ 目录与 cordis.patch.yml、package.json 组成的插件目录放进 %USERPROFILE%\.dsh\profiles\desktop\plugins\dsh-approval-float\（或执行 dsh plugin install）。
3. 装宿主补丁：确认 DSH 桌面版安装目录（默认 %LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app 或自定义安装路径下的 resources\app），确认 lib/main.js 和 lib/preload-app.cjs 存在，先备份为 .orig。
4. 在 resources\app 目录内执行：
   git -c core.autocrlf=false apply <仓库目录>\patches\0001-approval-cards-toast-main.patch
   git -c core.autocrlf=false apply <仓库目录>\patches\0002-approval-cards-preload.patch
   如果 apply 失败，停下来告诉我 DSH 版本号，不要强行打补丁。
5. 把仓库 files\lib\ 下的所有文件复制到 resources\app\lib\，files\renderer\ 下的所有文件复制到 resources\app\renderer\。
6. 重启 DSH 桌面端，然后在一个会话里触发一次审批（比如让它跑一条命令），点开 DSH 窗口外，验证浮卡真的弹出来了、点"允许"后会话继续跑。
7. 验证通过后删除临时下载目录。
```

### 验证安装成功

在 DSH 会话里触发任意审批请求（比如让 agent 跑一条命令），然后**把鼠标点到 DSH 窗口外**。稍等片刻浮卡应弹出；点"允许"，会话应继续推进，不需要你切回去。

如果没弹：检查 `resources\app\renderer\` 下卡片文件是否存在，`fc resources\app\lib\main.js resources\app\lib\main.js.orig` 应显示差异（说明补丁已套用）。

### 卸载

```powershell
# 插件
dsh plugin remove dsh-approval-float

# 宿主补丁：还原备份
copy resources\app\lib\main.js.orig resources\app\lib\main.js
copy resources\app\lib\preload-app.cjs.orig resources\app\lib\preload-app.cjs
# 删除拷入的文件：win-approval-toast.{js,ps1}、win-approval-toast-activator.cpp、
# preload-approval-card.cjs、approval-toast-icon.png、renderer\approval-card.*、
# renderer\approval-preview.*
# 可选：删除 %LOCALAPPDATA%\dsh-approval-float（编译产物 + 动作记录）
# 可选：清除注册表 HKCU\Software\Classes\dsh-approval-float 与对应 CLSID 键
```

## 兼容性

| DSH 桌面壳 | 状态 |
|---|---|
| 0.2.2-rc.5（Windows） | 已验证：补丁干净套用，重放结果与运行版本一致 |
| 其他版本 | 大概率无法逐字节套用；补丁是针对 0.2.2-rc.5 桌面壳生成的 |

Windows Toast 行为矩阵：

| Windows 版本 | 全屏/勿扰下通道 | 说明 |
|---|---|---|
| Win11 22H2+（build ≥ 22621） | `urgent` | 系统紧急通知通道，横幅可见 |
| Win10 / 更早 Win11 | `alarm` | 报警通道，同样可越过勿扰 |
| 任何版本（非全屏/勿扰） | `reminder` | 持久显示，不自动消失 |

- 系统通知状态查询失败时安全回落 `reminder`，不会报错。
- **唯一弹不出的场景：独占全屏 DirectX 游戏**——Windows 通知系统在该场景本身不画横幅，任何通道都一样，属系统行为。

## 仓库结构

```
lib/                    # 插件本体（browser half：审批监听、浮卡路由、grants）
  client.js             #   插件主逻辑
  index.js              #   插件 host half 空壳
cordis.patch.yml        # 插件清单
package.json
patches/
  0001-approval-cards-toast-main.patch     # 宿主 lib/main.js diff（仅特性 hunks）
  0002-approval-cards-preload.patch        # 宿主 lib/preload-app.cjs diff
files/
  lib/win-approval-toast.js                # Toast 引擎（场景选择、COM 通道、注册表）
  lib/win-approval-toast.ps1               # PowerShell Toast XML 渲染 + QUNS 查询
  lib/win-approval-toast-activator.cpp     # 原生 COM activator 源码（运行时自动编译）
  lib/preload-approval-card.cjs            # 卡片窗口 preload 桥
  lib/approval-toast-icon.png              # Toast 图标
  renderer/approval-card.{html,css,js}     # 浮卡 UI
  renderer/approval-preview.{html,api.js}  # 独立预览页（壳不加载）
docs/screenshots/                          # 上面的截图
```

## 测试说明

离线回归套件（Node 直接跑，无需 DSH 实例）：

- `harness-approval-toast.mjs` — Toast 模块：场景选择、token 生命周期、注册表写入、PS1 渲染（43 断言）
- `harness-approval-card-main.mjs` — DesktopCardWindow 生命周期：创建/应答/超时/销毁（21）
- `harness-approval-contract.mjs` — preload API 与主进程 handler 的 IPC 契约（14）
- `harness-approval-float.cjs` — 插件 half：空闲检测、grants、Toast 路由（mock desktop）

人工验证：设置全屏应用或勿扰状态，在 DSH 会话里触发审批，确认 Toast 横幅可见且按钮能结算待审批项（已在 Windows 11 build 26300、QUNS state=2 → `urgent` 上验证）。

## 隐私说明

- 插件**零网络出口**：没有任何 fetch / WebSocket / 外部请求，全部数据走 DSH 本机 IPC。
- 不读写你的文件，不访问凭证
- 卡片上显示的内容仅限审批请求标题/正文和任务所在项目路径（`cwd`），这些本来就会出现在你自己的屏幕上。

## 范围与来源声明

- 宿主补丁**只含特性 hunks**。开发机桌面壳上的本地杂项改动（installer 交接钩子、`--max-http-header-size` 
- README 截图来自真实使用中的卡片，仅展示 UI 样式。

## License

MIT

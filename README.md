# App-Deck

跨平台「项目台账 + 脚本按钮控制台」。一个网页管理你所有的 Web 应用与运维脚本：项目置顶、分组管理、双模执行、TCP 端口探活、OS 原生服务保活、pm2 托管按钮以及 AI 自动接入。

---

## 界面预览

![App-Deck 控制台界面预览](docs/images/screenshot_ui.png)

---

## 为什么选择 App-Deck

当本地 Web 应用与开发脚本越来越多时，启动、停止、查日志都要进各个目录敲命令，还要反复记忆端口与命令参数。App-Deck 将本地所有项目运维收敛为一个极简、高质感的现代化控制台：

- **一屏尽览**：打开 `http://localhost:6969` 即见所有项目、端口状态与快捷按钮。
- **底部输出面板**：支持多模态（📄 文本 / {} JSON 树 / 📋 Markdown）即时渲染、内容 Grep 过滤搜索与 SSE 实时推流。
- **双模执行**：
  - **托管按钮 (pm2)**：交由 pm2 后台按需常驻守护（`--no-autorestart`，由控制台手动/API 启停，支持系统开机自启拉起）。
  - **执行按钮 (exec)**：直接执行一次性脚本，秒级捕获输出、退出码与历史日志。
- **服务探活**：真实 TCP 连接实时探活，端口通畅即亮起翡翠绿呼吸灯，在线/离线一目了然。
- **支持网页实时修改按钮的脚本**：在网页端随时点击编辑修改按钮的执行脚本（例如将 `tail -1 logs/catalina.log` 秒级调整为 `tail -10 logs/catalina.log`），保存即时持久化生效，无需重启服务或改配置文件。
- **项目置顶**：常用项目一键置顶（Pinned），多项目置顶按时间智能排序。
- **按钮级多模态渲染**：支持按钮声明 `outputFormat`，Dock 自动呈现 **JSON 折叠语法树**、**Markdown 图文** 与 **内置离线 Mermaid v11 高清架构图（支持流程图与 architecture-beta 系统大盘）**。
- **多形态参数化按钮 (Typed Params)**：支持按钮定义动态参数（文件拖拽解析、密码掩码、数字校验、开关），双轨支持 `{{key}}` 命令模板原始替换（请仅用于受信任参数）与 `"$PARAM_<KEY>"` 环境变量自动注入（推荐用于非受信任输入）。
- **内置原生 MCP Server (Model Context Protocol)**：自带标准 MCP 服务，支持 stdio 与 HTTP/SSE 双通道，无缝接入 Claude Desktop、Cursor、Antigravity、OpenCode 等 AI Agent，支持资源秒级预热（`appdeck://apps`、`appdeck://guide`）。
- **AI 自动化接入与跨 Agent 运维**：人类与 AI 共享一套项目运维资产，换用任何新 Agent 均可一键接管，杜绝脚本散落。

---

## 核心特性

| 特性 | 说明 |
|---|---|
| **原生 MCP Server 支持** | 内置标准 Model Context Protocol，支持 Claude/Cursor 一键挂载 5 大 Tools 与 Resources 资源预热 |
| **多形态参数化表单** | 按钮声明 `params` Schema，支持文件拖拽路径提取、密码掩码、模板替换与 `PARAM_*` 环境变量注入 |
| **项目台账** | 项目分组与按钮卡片，一屏流直观布局，无繁琐层级 |
| **项目置顶** | 卡片一键置顶/取消置顶，最新置顶自动排在最前 |
| **一键本地终端** | 卡片一键唤醒本地终端（Terminal / Windows Terminal / Linux）并自动 `cd` 进入项目目录 |
| **多模态与 Mermaid v11 架构图** | 按钮声明 `outputFormat`，Dock 自动精准直显（📄 文本 / {} JSON 树 / 📋 Markdown 与 **内置离线 Mermaid v11 拓扑与架构大盘**） |
| **工作区 Master-Detail 底部 Dock** | 底部沉浸式工作区，左栏执行流水与实时参数展示，右栏多模态输出实时渲染、一键复制与 Grep 过滤 |
| **跨 Agent 运维中枢** | 集中收敛管理各项目常用运维命令，杜绝不同 Agent 把脚本乱写在各目录 |
| **F/Esc 极速键盘流** | 支持按 **`F`** 唤醒/切换全屏、按 **`Esc`** 还原/收起 Dock，右上角对称配备 `<kbd>F</kbd>` 与 `<kbd>Esc</kbd>` 实体热键指引 |
| **SSE 实时流式日志** | 毫秒级流式输出管道，执行中实时滚动推流，支持进程强杀（Cancel）与暂停自动滚动 |
| **执行记录管理** | 精确时间戳（月-日 时:分:秒），支持网页端单条记录精准删除与项目历史一键清空 |
| **修改按钮脚本** | 支持网页实时修改按钮的脚本与参数，内置 4 种脚本形态（单行/复合/内联 Python/内联 Bash）一键填入模板 |
| **端口探活** | 配置端口后增量并发 TCP 探活，一体化状态胶囊秒级感知 |
| **双模按钮** | 托管（pm2 后台按需常驻/启停）与执行（单次脚本/输出捕获/取消）|
| **全局检索** | 支持快捷键 `⌘K` / `Ctrl+K` 模糊搜索项目名、ID、路径、端口与命令 |
| **响应式布局** | 深度适配移动端（手机）、平板与桌面大屏，卡片流式折行排版，Dock 自适应分栏 |
| **完整 i18n 国际化** | 100% 双语支持（默认中文，支持一键切换英文），词条全量对齐覆盖 |
| **深浅色与色盘** | 默认 Obsidian 深色空间，支持深浅外观切换及 4 套精调主题强调色 |
| **跨平台支持** | 完整支持 macOS、Linux 与 Windows（含 GBK/UTF-8 智能双轨解码） |
| **原生常驻与开机自启** | App-Deck 自身直连系统用户级原生服务（macOS `launchd` KeepAlive / Linux `systemd --user` / Windows `schtasks`），免管理员权限 |
| **AI 自动对接** | 幂等 HTTP API 与 MCP 原生协议直连，顶部内置「AI 接入」按钮一键复制对接提示词 |

---

## 技术架构

```mermaid
flowchart TD
    subgraph HumanClient ["前端客户端 WebUI (人类控制台)"]
        UI["App-Deck 控制台 (SPA)"]
        UI -->|"i18n / 响应式布局 / 快捷键 ⌘K / 参数弹窗 / 主题色盘"| UI
    end

    subgraph AIAgents ["AI Agent 生态 (Claude Desktop / Cursor / Antigravity / OpenCode)"]
        Agent["AI 工程师 / 运维 Agent"]
    end

    subgraph Backend ["后端服务与协议中枢 (Node.js :6969)"]
        Router["HTTP API 路由调度 & SSE 端点"]
        McpServer["内置 MCP Server<br/>(stdio 通道 / SSE 通道)"]
        ParamEngine["参数校验与模板插值引擎<br/>({{key}} 替换 & PARAM_* 注入)"]
        Store["数据存储引擎 (Store)"]
        Probe["TCP 端口探活引擎"]
        
        UI <==>|"RESTful API / SSE Stream"| Router
        Agent <==>|"MCP 协议 (stdio / SSE / Resources)"| McpServer
        McpServer --> Router
        Router --> ParamEngine
        Router --> Store
        Router --> Probe
    end

    subgraph HostService ["系统原生服务层 (App-Deck 自身)"]
        OSService["OS 原生服务托管<br/>(launchd / systemd --user / schtasks)<br/>开机自启 & KeepAlive 保活"]
    end

    subgraph Execution ["双模执行层 (项目按钮)"]
        PM2["pm2 托管管理器<br/>(managed 按钮按需常驻启停)"]
        Subprocess["Subprocess 执行器<br/>(单次脚本 / 环境变量注入 / 输出捕获 / 超时取消 / 实时推流)"]
        
        ParamEngine -->|"managed 模式"| PM2
        ParamEngine -->|"exec 模式"| Subprocess
    end

    OSService -->|"托管与保活"| Router
    Router -.->|"启动时按需恢复快照"| PM2

    subgraph Storage ["持久化层 (~/.app-deck/)"]
        AppsJson[("apps.json<br/>项目与按钮台账")]
        HistoryJson[("history.json<br/>执行历史与日志")]
        
        Store <--> AppsJson
        Store <--> HistoryJson
    end

    Probe -.->|"TCP 真实探活"| TargetApps["本地 Web 服务 (127.0.0.1:port)"]
    PM2 -->|"守护托管"| TargetApps
    Subprocess -->|"自动化执行"| TargetScripts["构建 / 依赖 / 运维脚本"]
```

- **后端**：Node.js（>= 18），RESTful HTTP API 与 MCP Server 双轨并行，UI 仅作为 API 的轻量客户端。
- **数据持久化**：`~/.app-deck/apps.json`（项目配置）与 `~/.app-deck/history.json`（执行历史）。
- **默认端口**：固定 `6969`。

---

## 快速开始

### 1. 准备环境

- Node.js >= 18（https://nodejs.org）
- （可选）安装 pm2 进程管理（仅项目内 `managed` 托管按钮需要，App-Deck 自身已无需 pm2）：
  ```bash
  npm install pm2 -g
  ```

### 2. 启动服务

```bash
cd app-deck
npm start
```

浏览器打开 `http://localhost:6969` 即可开始使用。

---

## 生产运行与后台守护

### 日常推荐运行（OS 原生服务常驻保活）

```bash
cd app-deck
npm start
```

服务启动后，在 App-Deck 界面右上角「系统引擎」菜单中即可直接可视化开关「守护进程」与「开机自启」：
- **macOS**：用户级 `LaunchAgent`（`com.app-deck.server` 支持 `KeepAlive` 崩溃自动重启与 `AbandonProcessGroup` 保护子进程，仅开自启时使用 `com.app-deck.startup`，免 `sudo`）
- **Linux**：用户级 `systemd --user`（`app-deck.service`，`KillMode=process`，开启守护时 `Restart=always`，无用户总线时返回手动命令）
- **Windows**：用户级计划任务（`AppDeck` 登录自启，取消 72h 超时限制并隐藏任务项）；后台常驻通过无黑框独立进程 + PID 追踪实现（注：任务计划不提供 OS 级秒级崩溃重启）

> 项目内的 `managed` 类型托管按钮继续使用 `pm2` 守护；App-Deck 启动时若检测到 `pm2` 当前列表为空且 `dump.pm2` 存在非 `app-deck` 项目，会顺带自动执行 `pm2 resurrect` 恢复托管服务。

### 常用状态与日志排查

```bash
# macOS (launchd)
launchctl print gui/$(id -u)/com.app-deck.server
tail -f ~/.app-deck/logs/server.out.log ~/.app-deck/logs/server.err.log

# Linux (systemd --user)
systemctl --user status app-deck.service

# Windows (schtasks)
schtasks /Query /TN AppDeck
```

---

## 目录结构

```
app-deck/
├── src/            # 后端核心源码
│   ├── index.js    # HTTP API 服务入口与路由调度
│   ├── mcp.js      # 内置 MCP Server (Tools 与 Resources 资源预热)
│   ├── shared.js   # 前后端共用校验、参数解析、日志聚合与网络辅助函数
│   ├── store.js    # JSON 数据持久化引擎
│   ├── executor.js # 跨平台 Subprocess 执行器 (含 Buffer 解码与 SSE 事件源)
│   ├── service.js  # 跨平台 OS 原生服务托管 (launchd / systemd / schtasks)
│   └── pm2.js      # pm2 CLI 托管按钮集成封装
├── public/         # 前端单页应用 (SPA)
│   ├── index.html  # 页面骨架
│   ├── style.css   # 现代化 Obsidian 深浅主题样式 (响应式适配)
│   ├── sanitize.js # 前端 XSS 净化、URL 白名单与参数脱敏校验工具
│   ├── app.js      # 客户端交互、探活、多模输出渲染与流式监听
│   └── i18n.js     # 中英双语国际化字典
├── test/           # 自动化测试用例 (node:test)
│   ├── api.test.js             # REST API、安全边界与生命周期集成测试
│   ├── executor.test.js        # 子进程执行器、编码与超时强杀测试
│   ├── frontend.test.js        # 前端净化、i18n 与样式合约测试
│   ├── mcp.test.js             # MCP Server (stdio & SSE & Resources) 测试
│   ├── pm2.test.js             # pm2 进程管理集成测试
│   ├── service.test.js         # OS 原生常驻与开机自启服务单元测试
│   ├── runtime-scripts.test.js # 小爱网关与微信推送脚本单测
│   └── store.test.js           # 存储并发队列与权限单元测试
├── docs/           # 项目文档与资源
│   ├── images/     # UI 界面预览截图
│   └── AGENT_GUIDE.md # AI Agent 接入规范与 API / MCP 完整参考
└── package.json
```

---

## 自动化测试

项目内置完整的端到端与单元测试套件：

```bash
npm test            # 运行全部自动化测试用例 (node --test)
```

---

## 文档与 AI 接入

- [AI 接入指南与 API / MCP 规范文档](docs/AGENT_GUIDE.md)
- 点击控制台右上角 **「AI 接入」** 按钮，可直接复制适配给大语言模型的专用 Prompt 与 MCP 配置，助您通过 AI 助手自动化管理所有项目。

---

## 功能迭代与交付记录

### 已交付特性
- [x] **跨平台 OS 原生服务托管与保活**：App-Deck 自身脱离 PM2，直连 macOS `launchd`、Linux `systemd --user`、Windows `schtasks` 实现开机自启与后台保活，并在启动时按需自动恢复已保存的 PM2 托管项目。
- [x] **内置原生 MCP Server 支持**：支持 `stdio` 与 `HTTP/SSE` 双通道，提供 5 大 Tools 与 `appdeck://apps` Resources 资源预热。
- [x] **轻量参数化按钮 (Param Schema)**：支持文本、数值、下拉选择等参数规格，支持 `{{key}}` 模板插值与 `PARAM_*` 环境变量注入。
- [x] **一键唤醒本地终端**：跨平台（macOS / Windows / Linux）自动 `cd` 唤醒本地终端。
- [x] **按钮级输出格式声明与 Dock 自动多模态渲染**：支持按按钮定义 `outputFormat`（ANSI 彩色文本 / JSON 折叠语法树 / Markdown 与 Mermaid 架构图），Dock 自动精准直显。
- [x] **跨 Agent 协同运维中枢**：统一项目运维资产，消除跨工具脚本散落，提供标准 4 步接管 SOP。
- [x] **流式日志管道 (SSE)**：长脚本与进程输出毫秒级推流渲染，支持面板内暂停滚动与一键强杀终止。
- [x] **执行记录精细化管理**：月日+时分秒精确时间戳、网页端一键清空与单条删除。
- [x] **全功能 i18n 与响应式布局**：100% 中英无缝切换，深度适配手机、平板与桌面端。

### 规划中特性
- [ ] **内置 Web 极速命令栏**：卡片内置轻量命令行输入浮层，支持 Tab 键本地文件/路径补全与 `↑`/`↓` 历史命令栈，调试成功后支持一键「⭐ 固化为按钮」。

---

## License

MIT

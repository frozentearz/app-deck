<p align="center">
  <img src="https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/logo.svg" width="96" height="96" alt="App-Deck logo" />
</p>

<h1 align="center">App-Deck</h1>

<p align="center">
  一个本地优先的项目控制台与脚本工作台——统一管理服务启停、端口探活、流式日志与 MCP 接入。
</p>

<p align="center">
  <a href="https://github.com/frozentearz/app-deck/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/frozentearz/app-deck/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" />
  <img src="https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-475569?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/MCP-ready-6366f1?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/i18n-%E4%B8%AD%20%7C%20EN-06b6d4?style=flat-square" alt="i18n" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="docs/AGENT_GUIDE.md">API &amp; MCP 指南</a> · <a href="CHANGELOG.md">更新日志</a>
</p>

---

## 预览

![App-Deck 控制台总览](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/zh/overview.png)

| 拓扑图（Markdown + Mermaid v11） | 发版报告（GitHub Release 监听） |
| :---: | :---: |
| ![全网设备拓扑图](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/zh/dock-mermaid.png) | ![GitHub 最新更新报告](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/zh/dock-markdown.png) |

| JSON 输出与密钥脱敏 | 参数化表单（文件拖拽 / 数字 / 开关） |
| :---: | :---: |
| ![JSON 输出与密钥脱敏](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/zh/dock-json.png) | ![视频压缩参数表单](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/zh/param-modal.png) |

---

## 为什么做 App-Deck

本地 Web 服务和运维脚本越来越多时，总得反复切换目录、记端口、拼参数。App-Deck 把它们收敛到一个 `127.0.0.1:6969` 控制台里，让**人**和 **AI Agent** 共用同一套运维资产。

| 能力 | 说明 |
| :--- | :--- |
| **原生常驻保活** | App-Deck 自身直连系统用户级服务（macOS `launchd` / Linux `systemd --user` / Windows `schtasks`），免管理员权限 |
| **双模按钮执行** | `managed`（可选 `pm2` 按需常驻启停）+ `exec`（单次脚本、实时 SSE 推流、强杀取消） |
| **多模态输出 Dock** | 按按钮声明 `text` / `json` / `markdown`，内置离线 `marked` 与 Mermaid v11 拓扑渲染 |
| **参数化表单** | 支持文本、数字、下拉、开关、文件/目录路径与 `secret` 密码脱敏，注入 `PARAM_*` 环境变量 |
| **原生 MCP Server** | 支持 `stdio` 与 `HTTP/SSE` 双通道，开箱暴露 5 个工具与 `appdeck://` 预热资源 |
| **跨平台与双语** | macOS / Linux / Windows（UTF-8/GBK 双轨解码），100% 中英切换、深浅色与 `⌘K` 全局检索 |

---

## 架构

![App-Deck Architecture](https://raw.githubusercontent.com/frozentearz/app-deck/main/docs/images/architecture.svg)

---

## 快速开始

**环境要求**：Node.js `>= 18`；`pm2` 为**可选项**（仅项目内的 `managed` 托管按钮需要，App-Deck 自身不依赖 `pm2`）。

```bash
npm i -g app-deck
app-deck
```

打开 <http://127.0.0.1:6969> 即可使用。所有个人数据与日志隔离存放在 `~/.app-deck/`（目录权限 `0700`、数据文件 `0600`）。想快速体验全部玩法，可导入 [examples/demo-apps.json](examples/demo-apps.json)（家庭与本机控制、云端与 GitHub 巡检、开发者急救箱、网络与通知中枢）。

> 提示：如需开启「系统托管」长期常驻，请使用 `npm i -g app-deck`（避免使用 `npx` 临时目录）。升级时执行 `npm update -g app-deck` 后重启服务即可。

<details>
<summary>从源码运行</summary>

```bash
git clone https://github.com/frozentearz/app-deck.git
cd app-deck
npm install && npm start
```

</details>

---

## 系统常驻与开机自启

启动后在右上角 **「系统引擎」** 面板直接开关，无需手动写配置：

| 平台 | 机制 | 行为说明 | 状态排查 |
| :--- | :--- | :--- | :--- |
| **macOS** | `launchd` (`LaunchAgent`) | `KeepAlive` 秒级重启 + `AbandonProcessGroup`；仅开自启时使用独立标签 | `launchctl print gui/$(id -u)/com.app-deck.server` |
| **Linux** | `systemd --user` | `KillMode=process`，开启守护时 `Restart=always`；无用户总线时给出手动命令 | `systemctl --user status app-deck.service` |
| **Windows** | `schtasks` + 独立进程 | 任务计划管登录自启（UTF-8 XML、无 72h 超时）；后台常驻由独立 PID 追踪 | `schtasks /Query /TN AppDeck` |

> App-Deck 启动时若检测到 `pm2` 当前无运行实例且 `dump.pm2` 存在非 `app-deck` 项，会自动执行一次 `pm2 resurrect` 恢复已保存的托管项目。

---

## AI / MCP 接入

点击界面右上角 **「AI 接入」**，可一键复制适配当前端口与路径的 MCP 配置：

```json
{
  "mcpServers": {
    "app-deck": {
      "command": "node",
      "args": ["/path/to/app-deck/src/mcp.js"],
      "env": { "APP_DECK_URL": "http://127.0.0.1:6969" }
    }
  }
}
```

完整 REST API、参数 Schema 与接入规范见 [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md)。

---

## 开发与测试

```bash
npm run dev      # 监听重启模式
npm run check    # 语法校验
npm test         # 运行全部自动化测试 (node:test)
```

---

## 文档导航

- [AI 接入与 API 指南](docs/AGENT_GUIDE.md)
- [安全模型与漏洞报告](SECURITY.md)
- [贡献指南](CONTRIBUTING.md)
- [更新日志](CHANGELOG.md)
- [第三方离线依赖说明](public/vendor/README.md)

---

## License

[MIT](LICENSE)

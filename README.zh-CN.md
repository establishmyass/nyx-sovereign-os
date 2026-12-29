<p align="center">
  <img src="docs/pictures/nyx.svg" width="112" alt="Nyx">
</p>

<h1 align="center">Nyx Sovereign OS</h1>

<p align="center">
  <strong>运行在你自己服务器上的主权个人 AI 操作系统。</strong><br>
  零外部 npm 运行时依赖 · Rootless Podman 隔离 · Vault v3 盲填加密库 · 支持 API Key 与官方 CLI 订阅计划
</p>

<p align="center">
  <a href="https://github.com/establishmyass/nyx-sovereign-os/releases/latest"><img src="https://img.shields.io/github/v/release/establishmyass/nyx-sovereign-os?label=release" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D24-339933.svg" alt="Node >= 24"></a>
  <a href="scripts/verify-pure-nyx.mjs"><img src="https://img.shields.io/badge/runtime%20npm%20deps-0-brightgreen.svg" alt="Zero Runtime Dependencies"></a>
  <a href="deploy/vps/README.md"><img src="https://img.shields.io/badge/deploy-rootless%20Podman-892CA0.svg" alt="Rootless Podman"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#安全与隐私边界">安全边界</a> ·
  <a href="#诚实边界与限制">已知限制</a> ·
  <a href="#从源码构建">从源码构建</a> ·
  <a href="#文档索引">文档索引</a>
</p>

---

Nyx 是一个部署在**你自己的服务器**（或个人电脑）上的个人 AI 助手与自主执行工作台，支持中英双语 Web 应用、桌面客户端（Linux / Windows / macOS）、Android 客户端及主流聊天软件接入。从一次对话开始，按需开启隔离浏览器、邮箱、编程代理、电脑控制、实时语音屏幕协作与定时自主任务。

- **数据完全留在本机。** 对话记录、Git 版本化的 Markdown 记忆库、Vault v3 凭据与浏览器配置都保存在你的服务器上。没有中心化 Nyx 账号，也没有内建遥测——只有你主动配置的模型、语音、搜索或聊天服务商才会收到相应请求。
- **自有极简内核 + 热插拔外骨骼。** Node 24 TypeScript 服务端内核实现**零外部 npm 运行时依赖**（由 `pnpm run verify:pure` 强制门禁校验），搭配 Go 编写的 Fail-Closed 出口路由器。模型厂商、官方订阅 CLI、搜索引擎、编程代理与 MCP 工具均可自由替换。
- **以真实生产力为导向，同时守住硬边界。** 面向日常开发、信息调研、邮件处理、浏览器业务与服务器运维，将容器隔离、费用上限、凭据盲填与不可逆操作审批融为一体。

## 快速开始

### 环境要求

- **VPS 服务器**：完整版 Debian 或 Ubuntu 服务器，具备 `systemd`、cgroup v2、user namespaces 及至少 10 GB 可用磁盘（开启隔离 Chromium 建议 4 GB 内存，不开浏览器需 2 GB）
- **域名**：一个你可修改 DNS 记录的域名或子域名
- **验证器**：手机上的 TOTP 身份验证器 App
- **AI 模型**：任一 API Key（DeepSeek、Anthropic、OpenAI、Google、xAI、OpenRouter 或本地/OpenAI 兼容接口）**或**已登录的官方订阅计划 CLI（`claude-plan`、`codex-plan`、`antigravity-plan`）

### 一键安装或升级（VPS）

通过 SSH 登录服务器并执行：

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/install.sh | bash
```

安装脚本会自动完成以下步骤：

1. **全量 rootless Podman 运行**：创建专用无特权系统账号 `nyx-podman`，通过 systemd socket-activation 启动 Caddy 自动签发 HTTPS 证书（80/443 端口），并配置 UFW 防火墙（始终保留 SSH 端口）。
2. **旧版 Docker 自动无损升级**：若检测到服务器上已安装旧版 Docker 版 Nyx，脚本会自动先生成经校验的 `age` 加密备份，将主数据、工作区、浏览器 Profile、证书与配置原地流式迁移至 rootless Podman；若构建或启动失败则自动无损回滚回原 Docker；待 `/api/health` 健康检查通过后，仅清理 Nyx 专属旧 Docker 资源（不触碰宿主机其他 Docker 服务）。
3. **首次私密认领**：HTTPS 就绪后，终端会打印一个 **10 分钟有效的私密首次登录链接** 与一个 **公开客户端下载二维码**。请确保终端私密（关闭录屏和剪贴板同步）。打开链接核对域名、设置密码与两步验证、妥善保存 10 个恢复码，然后接入模型即可开始使用。
4. **后续升级**：重复执行上方命令或运行 `nyx update`。首次从 **4.2 升级到 5.0** 请先[手动备份](docs/5.0.md#before-switching-from-42)，并直接使用上方 5.0 一键命令（不要运行旧版 4.2 的 `nyx update`）。首次链接过期可通过 SSH 运行 `nyx link` 重新签发。

### 一键卸载（VPS）

```bash
curl -fsSL https://raw.githubusercontent.com/establishmyass/nyx-sovereign-os/main/uninstall.sh | bash
```

完整 `/opt/nyx` 安装会自动委托给 `nyx uninstall`（可选**先校验加密备份再卸载**或彻底清除），也支持安全清理残缺的 Podman 安装、旧版 Docker 安装及独立 `systemd` 安装，绝不删除 SSH 规则、宿主机公共软件包或无关容器。

### 客户端与其他部署方式

| 方式 | 获取与指南 |
| --- | --- |
| **Web 应用（中/英双语）** | 访问 `https://<你的域名>`（支持桌面及 iPhone/Android 安装为 PWA） |
| **桌面端（Linux / Windows / macOS）** | [最新 Release 下载](https://github.com/establishmyass/nyx-sovereign-os/releases/latest)（`AppImage`、`.deb`、`.exe`、`.zip`） · [桌面端说明](apps/desktop/README.md) |
| **Android 客户端** | [最新 Release 下载](https://github.com/establishmyass/nyx-sovereign-os/releases/latest)（混合签名 `nyx-android.apk`） · [Android 说明](apps/android/README.md) |
| **本机直接运行（无需域名）** | [从源码本地运行](docs/guide.md#on-your-own-computer) |
| **无容器 `systemd` 服务** | [独立 systemd 部署指南](deploy/vps/README.md#3-without-docker-systemd) |

## 系统架构

Nyx 将极简零依赖核心与各执行沙箱严格解耦，容器间仅通过专用 Unix Domain Socket 通信。记忆库、Vault v3 密钥与会话始终留在 `sovereign-agent` 内部，绝不挂载到工作区、浏览器或桌面容器中。

```mermaid
flowchart LR
  Clients["Web · 桌面端 · Android · 聊天软件"] -->|HTTPS 443| Caddy["sovereign-caddy (Socket 激活 TLS)"]
  Caddy --> Agent["sovereign-agent (核心 · Vault v3 · Sentinel · 路由 · 记忆)"]
  Agent -->|workspace_door| Workspace["sovereign-workspace (命令行 · 文件 · 编程代理)"]
  Agent -->|browser_door| Browser["sovereign-browser-vault (Chromium · 凭据盲填)"]
  Agent -->|desktop_door| Desktop["sovereign-desktop (离线图形桌面与办公)"]
  Agent -->|care.sock| Care["nyx-server-care (设备签名主机运维)"]
  Agent -.->|可选| Egress["sovereign-egress (Go Fail-Closed 出口路由)"]
  Workspace -.->|可选| Egress
  Browser -.->|可选| Egress
```

详见 [架构设计文档](docs/architecture.md) 与 [Nyx 宪章](CONSTITUTION.md)。

## 核心能力

### 模型接入、订阅计划与智能路由
- **API Key 与本地模型**：原生支持 DeepSeek、Anthropic、OpenAI、Google、xAI、OpenRouter 以及本地 OpenAI 兼容服务（如 Ollama / vLLM）。
- **官方 CLI 订阅计划后端**：支持复用已认证的官方订阅 CLI（`claude-plan`、`codex-plan`、`antigravity-plan`），无需额外按量付费即可与 API Key 并行使用。
- **多角色智能路由与预算保护**：支持 7 类任务角色路由、`balanced / quality / cost / speed` 路由偏好或手动锁定路由，并内建单目标上限（默认 `$3` / 40 轮）与每日费用硬顶。

### 多 Bot、自主目标与定时任务
- **按任务隔离的多 Bot**：主 Bot 跨设备保持一条连续对话；可随时按需创建专用 Bot，各自拥有独立指令、工具权限、记忆边界、浏览器 Profile 与每日预算。
- **可恢复的后台执行**：Activity 面板实时追踪长任务并支持断点续跑；支持定时计划、来信触发与 Webhook 触发；Library 中交付文件附带 SHA-256 校验回执。

### 隔离浏览器与 Vault v3 盲填
- **独立容器化 Chromium**：桌面端与手机端均可实时查看画面，遇到验证码、2FA 或人工核验时一键 **Take over** 接管操作。
- **凭据零暴露盲填**：在 Vault v3 中加密存储网站账号、支付卡片与联系资料；浏览器工具 `sign_in` / `fill_card` 仅在校验通过的 HTTPS 表单中直接注入数据，模型上下文全程不可见明文密码或卡号。

### 编程代理、工作区、MCP 与技能进化
- **隔离执行工作区**：在 `sovereign-workspace`（或本地 Linux Bubblewrap）中运行代码、处理文档与表格、生成页面与报表。
- **外部编程代理委派（ACP）**：在独立项目副本中调用 [Claude Code、Codex、Antigravity 或 FreeHand](docs/guide.md#coding-agents)，全程隔离主记忆与密钥库。
- **MCP 与自进化技能**：按需加载经过 SHA-256 锁定的 MCP 服务，用自然语言编写 `SKILL.md` 技能，并审阅从纠错中提炼的偏好规则（支持为纯风格类规则开启自动采纳）。

### 记忆库、邮箱、搜索与即时通讯
- **Git 版本化记忆**：透明可编辑的 Markdown 记忆文件，完整保留 Git 修改记录与证据来源，支持按 Bot 严格隔离、随时回滚或彻底删除。
- **邮件与日历**：支持 Gmail、Outlook、iCloud、Yahoo、Fastmail 及自定义 IMAP/SMTP 与 CalDAV（支持专属发件邮箱绑定、防串号草稿，以及 SMTP 回执丢失后对 Gmail / Outlook / Yahoo / AgentMail 的只读 Sent 核验）。
- **联网搜索**：支持 [Keenable](https://keenable.ai)、Tavily、Firecrawl、Brave、Exa 或自建 SearXNG，自动故障切换。
- **多端消息接入**：支持 Telegram、Discord、Slack、WhatsApp、飞书（Feishu）、QQ、SMS 与 X。

### 语音、连续屏幕共享与电脑协同
- **语音与实时通话**：支持配置本地或云端语音识别/合成；可选开启 [WebRTC 直连语音通话](docs/realtime.md)，支持随时打断，并在桌面浏览器、桌面端与 Android 上按需授权**单帧、定时或连续屏幕共享**。
- **配对电脑控制**：通过桌面客户端配对 Linux / Windows / macOS 电脑，按应用与时长精细授权；本地键鼠操作始终最高优先，连按两次 **Esc** 立即中断控制。

## 安全与隐私边界

| 安全层 | 机制说明 |
| --- | --- |
| **运行时隔离** | VPS 采用 rootless Podman（`nyx-podman`、`cap-drop=ALL`、`no-new-privileges`、Chromium 显式 seccomp 白名单）；本地 Linux 采用 Bubblewrap。无隔离环境下每条命令均需人工确认。 |
| **Vault v3 加密** | 采用 `AES-256-GCM` 认证加密 + 每次写入独立派生 256-bit `HKDF-SHA512` 子密钥 + `scrypt`（128 MiB）口令派生（具备 128-bit 抗量子对称安全强度），保护 API Key、网站登录、卡片、联系资料、附件与密封页面。 |
| **Sentinel 安全闸门** | 默认「先问我」权限策略；即便在完全权限下购买操作仍需显式审批；外部内容污染标记；MCP 工具 Schema 的 SHA-256 锁定；金融、加密货币/DeFi 与消息风险分级；无工具模型分拣触发邮件；群聊严格隐私隔离。 |
| **原生出口路由** | 可选 Go 出口路由器（`sovereign-egress`），按 Bot 或站点将流量分流至自有代理，阻断 UDP/QUIC 泄漏，并在代理不可达时 Fail-Closed 熔断。 |
| **访问控制与容灾** | 密码 + TOTP 动态口令 + 10 组恢复码；可选设备私钥签名的 `nyx server-care` 主机运维；`age` 加密备份与独立恢复密钥；漏洞私密披露机制见 [SECURITY.md](SECURITY.md)。 |

## 诚实边界与限制

- **单主人设计**：Nyx 面向单一拥有者；多人群聊无法访问私人记忆、文件或个人工具。
- **支付边界**：未集成原生支付处理器；浏览器付款仍需人工确认，且 `fill_card` 绝不自动提交付款表单。
- **平台限制**：不支持微信与 iMessage；iPhone 端请直接通过浏览器安装 Web App。
- **桌面系统差异**：Wayland 桌面控制仅支持 GNOME 且无法截图；本地工作区沙箱仅支持 Linux；Windows 与 macOS 桌面包目前未做商业代码签名，首次打开可能出现系统提示。
- **WebRTC 直连通话**：直连语音/屏幕通话会将设备 IP、麦克风音频与已授权屏幕帧直接发送至单独配置的 WebRTC 服务，不经过服务端代理，也不接入 Bot 工具或对话历史。

## 从源码构建

Nyx 使用 TypeScript 与 Go 编写，服务端**零外部 npm 运行时依赖**。需要 **Node 24+** 与 **pnpm 11**。

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run verify:pure     # 校验零外部运行时依赖、固定 SHA 的 Actions 与 NOTICE 归属
pnpm run test
```

| 目录 | 说明 |
| --- | --- |
| `packages/` | 核心 TypeScript 服务（`kernel`、`agent`、`memory`、`router`、`sentinel`、`auth`、`browser`、`workspace`、`coding`、`channels`、`voice`、`web/app`、`cli` 等） |
| `apps/desktop` | Linux / Windows / macOS 原生桌面客户端 |
| `apps/android` | 混合签名原生 Android 客户端 |
| `deploy/vps` | Rootless Podman 编排、Docker 自动迁移、防火墙、备份恢复与 `sovereignctl` |
| `sidecars/egress` | Go 编写的 Fail-Closed 出口网络路由器 |
| `scripts/` | VPS 一键安装、浏览器、邮件服务器与发版端到端校验套件 |

本地开发与无模型密钥体验请参阅[开发者指南](docs/guide.md#for-developers)。

## 文档索引

- [使用指南](docs/guide.md) — 完整安装、配置与日常使用手册
- [5.0 正式版特性与迁移说明](docs/5.0.md) — 5.0 改动汇总、4.2 升级检查清单与八大核心验收项
- [VPS 部署、迁移与备份恢复](deploy/vps/README.md) — Rootless Podman、Docker 迁移、加密备份、出口路由、Server Care 与卸载
- [系统架构](docs/architecture.md) · [实时语音与屏幕共享](docs/realtime.md) · [升级至 4.2 说明](docs/4.2.md)
- [桌面客户端](apps/desktop/README.md) · [Android 客户端](apps/android/README.md)
- [项目宪章](CONSTITUTION.md) · [安全策略](SECURITY.md) · [问题反馈与讨论](https://github.com/establishmyass/nyx-sovereign-os/issues)

---

本项目基于 [MIT 协议](LICENSE) 开源。少数文件吸收改编了同样采用 MIT 协议的 [Alma](https://github.com/yetone/alma) 部分实现，完整声明见 [NOTICE](NOTICE)。

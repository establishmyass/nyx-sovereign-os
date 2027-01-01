# Nyx Sovereign OS 8.0（半开源 Open-Core · 全链路后量子 · 个人主权 AI 操作系统）

[English Documentation](README.md)

Nyx Sovereign OS 是一款基于纯 **Go 1.27 + Rust** 原生构建的单主人全链路后量子个人主权 AI 操作系统：以 **NYX 本体** 为核心，将温润克制的胶片美学与互动生命球形、私人盲填加密保险箱、后量子私有云盘（WebDAV 挂载）、原生主权邮箱、带主人接管的 AI 隔离浏览器、带物理急停的 **Nyx Skydive 桌面领航**、自主长程目标与脉搏定时任务、一键记忆回滚，以及 **Cairn 事实-意图安全调查黑板** 与 **隔离并发代码修补引擎** 融为一体。

## 半开源 / 半闭源边界（Open-Core）

| 层级 | 目录 | 许可证 | 技术栈与资源占用 |
| --- | --- | --- | --- |
| **开源应用平台** | `open/web/`、`open/cli/`、`open/desktop/`、`open/android/`、`open/protocol/` | **MIT** | 柔和胶片层次感双语 Web 工作台（零依赖、12 套胶片配色、暖纸浅色 / 柔暗夜幕、可互动生命球形、⌘K 命令面板与 `/download` 分发中心）、纯 Go 静态 `nyx` CLI、零 FUSE `SHA3-512` 自验签原生 Linux `.AppImage` + `.deb`（内置 GTK+WebKit 外壳与纯 Rust `nyx-skydive`）、零谷歌 FCM Android `.apk` 外壳、OpenAPI 3.1 规范。零引用 `core/`。 |
| **闭源核心服务端** | `core/nyxd/` | **专有闭源** | 纯 Go 1.27 标准库静态二进制（`CGO_ENABLED=0`，约 10 MB，常驻内存约 10–15 MB，零第三方依赖）。 |
| **闭源高保障沙箱内核** | `core/nyx-sandbox/` | **专有闭源** | 纯 Rust 标准库无外部 Crate 静态裁切二进制（约 450 KB）：`CLONE_NEWUSER\|CLONE_NEWNET\|CLONE_NEWPID` 离线隔离、符号链接防逃逸、`setsid` 超时全进程组强杀、静态安全与非后量子密码审计器。 |

## 全链路后量子密码套件（NIST Category 5 / CNSA 2.0）

应用代码中**零经典非对称密码**（彻底禁用 `RSA`、`ECDSA`、`Ed25519`、`X25519`/`age`）：

- **备份封装（KEM）**：`ML-KEM-1024`（FIPS 203）+ `HKDF-SHA3-512` + `AES-256-GCM` 分块 `.nyxpqbak` 归档
- **数字签名**：`ML-DSA-87`（FIPS 204），用于防篡改审计链、备份头、客户端分发清单、云盘分享外链与代码补丁收据签名
- **浏览器高危审批**：IndexedDB 不可导出 512 位 WebCrypto `HMAC-SHA-512` 设备密钥
- **Vault v4-PQ、私人保险箱与私有云盘**：`AES-256-GCM` + 每次写入 / 每 64 KiB 分块独立随机盐 `HKDF-SHA3-512`
- **主密码派生与摘要传输**：RFC 7914 `scrypt`（128 MiB）、`SHA3-512`（FIPS 202）与强制 TLS 1.3（`X25519MLKEM768`）

## 完整产品矩阵（第一至第五波全量交付）

1. **NYX 互动球形、柔和胶片美学与提示词工坊**：原创手绘生命球形（12 种有机轮廓、12 套老胶片色系、8 种配饰、眼神跟随与物理反馈、暖纸浅色/柔暗夜幕模式）、跨端外观同步、**提示词与人设工坊**（主人专属全局/代码/安全指令与外部不可信数据严格隔离），以及 P3 渐进式工具按需披露（`tool_search`）。
2. **24/7 全天候自主、任务生命周期租约与持久化 P4 污染守卫**：三档 Sentinel 权限（`每次询问`、`定时窗口 1h/8h/24h` 与经设备加密签名的 `24/7 全天候自主`），长程任务自带执行租约绝不中途锁死；一旦会话接触外部网页或邮件，持久化 P4 Taint 守卫自动拦截越权工作区写入、长期记忆投毒与跨陌生域名数据外带。
3. **C++ 指纹内核 AI 浏览器（`fingerprint-chromium` + `Xvfb`）与 Nyx Skydive 桌面领航**：`Xvfb` 有头渲染 C++ 级反指纹内核（`--fingerprint` 种子改写、平台/品牌/CPU/时区/语言伪装、`AutoGeoAlign` 出口国对齐、WebRTC/QUIC/本机 DNS 全面封锁、多档案隔离、多标签管理、Set-of-Marks 视觉标号、多步可信 CDP 批处理、保险箱同域盲填与强制人工接管）；Skydive 支持 6 位配对码桌面领航与 **`Esc × 2`** 物理急停。
4. **私人盲填保险箱、后量子私有云盘与主权邮箱**：网站账密与动态 TOTP、身份卡片及加密笔记（明文永不进模型）；64 KiB 分块加密云盘支持 RFC 4918 WebDAV 本地挂载（`/webdav/`）与 `ML-DSA-87` 签名外链；纯 Go TLS IMAP/SMTP 邮箱带防注入隔离与 P5 防重复发送保护。
5. **自主脉搏定时任务、长程目标与记忆一键回滚**：支持周期巡检、断点续跑且带预算硬顶与 `SHA3-512` 交付收据的长程自主目标，以及 Markdown 记忆只追加版本时间线与一键回滚（`P6`）。
6. **Cairn 事实-意图调查黑板与隔离并发修补**：并发 OODA 安全调查超图黑板（支持限定目标域的 `browser_recon`）+ 4 路 Rust 隔离沙箱自动修补与 `ML-DSA-87` 签名收据。
7. **动态模型发现与四大官方 Code Plan 订阅直连**：彻底移除写死的过时模型预设，支持实时拉取各大厂商最新可用模型（`POST /api/v1/models/discover`），同时原生直连四大月付订阅（`cc-plan/*`、`codex-plan/*`、`grokbuild-plan/*`、`antigravity-plan/*`），隔离目录自动清空 API Key 确保零额外计费。
8. **Kokoro 风格智能出站代理（`preset:ai` + `preset:high-risk` + 浏览器全代理隔离）**：支持 SOCKS5/HTTP/HTTPS 故障关闭路由与 UDP/QUIC 阻断，并为指纹浏览器提供 100% 全流量走代理 + 代理端远程 DNS 专属通道（彻底消灭 IP 与时区错位），代理密码仅存本机 Vault v4-PQ 且严禁进入 `.nyxpqbak` 备份归档。

## 常用 CLI 命令

```bash
nyx status
nyx link
nyx plan list
nyx plan install cc && nyx plan login cc
nyx proxy status
printf '%s' 'PASS' | nyx proxy set --host <IP> --port <PORT> --protocol socks5 --user <USER> --password-stdin
nyx proxy test
nyx safe list
nyx drive list /
nyx browser status
nyx skydive pair "Workstation"
nyx pulse list
nyx memory revisions
nyx audit verify
nyx backup --out nyx-backup.nyxpqbak              # 会要求输入恢复口令
nyx restore nyx-backup.nyxpqbak --allow-foreign-identity   # 在新服务器上恢复
```

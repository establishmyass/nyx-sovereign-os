# Nyx Developer

## 中文

这是 Linux 与 Android 的独立内测渠道。服务端管理登录、任务回执和下载。已配对的 Linux 执行端负责修改、测试和签署测试包。可以在另一台电脑或服务器所在的 Linux 主机上运行执行端。手机是客户端，无需开放手机的操作权限。

### 先启动服务器

使用 Linux、Node.js 24 和 unzip。解压时保留符号链接。服务端、APK 和 AppImage 需来自同一次构建。下列命令仅监听本机，在用户目录创建独立的测试数据。

```bash
unzip Nyx-Developer-Server.zip
cd Nyx-Developer-Server
export NYX_HOME="$HOME/.nyx-developer"
export NYX_WORKSPACE="$NYX_HOME/workspace"
mkdir -p -m 700 "$NYX_HOME" "$NYX_WORKSPACE"
node packages/cli/dist/bin.js setup password
node packages/cli/dist/bin.js up --host 127.0.0.1 --port 3080
```

在桌面打开 http://127.0.0.1:3080 ，按提示用密码和动态口令登录。之后在相同环境只运行最后一行。Ctrl+C 停服。联网使用时，给这台服务配置受信任的 HTTPS 域名和支持 WebSocket 的反向代理，保留原有域名和请求来源，转发 `/nyx/computer`，允许完整下载 APK。手机与电脑使用同一 HTTPS 地址。请让 3080 仅在服务器本机可访问。

### 选择执行端

1. 在可信的 Linux 环境准备 Git、tar、Bubblewrap、Codex CLI 和 Nyx Git 仓库。需要可用的非特权用户命名空间。先在执行端运行 `codex login`，用自己的 ChatGPT 账户登录并运行 `codex login status` 确认。不需要将登录凭证传给 Nyx Server。开发任务固定用 GPT-6.3 Astra，推理档位 Medium，消耗该 ChatGPT 账户的额度。主 Bot 的一般聊天单独设置模型。
2. 准备 JDK 21、Android SDK 37、Build Tools 37.0.0 和 Gradle 9.9.4。配置 `JAVA_HOME`、`ANDROID_HOME`、`GRADLE_HOME` 和 `GRADLE_USER_HOME`（默认 ~/.gradle）。也可设置 `NYX_ANDROID_KIT` 指向含 jdk、sdk、gradle-9.9.4、gradle-cache 四个目录的工具包。先在自己审阅过的仓库里运行一次下方命令，准备本地依赖。远程任务的 Gradle 构建使用离线模式。
3. 从继承了上述变量的终端启动 AppImage。设置 → 能力中开启电脑操作和编程助手，在权限中允许使用设备。设置 → 电脑里配对，桌面系统密钥环需要解锁。打开 Nyx 托盘菜单，选“授权 Nyx 项目”，在本机选择 Nyx Git 根目录，核对服务器和提交。授权 30 分钟，可随时在托盘撤销。
4. 也可以在 Linux 主机上从解压的服务器目录运行第二条命令。按提示输入配对码。该进程只接受项目任务，连接只向外发起，不需要图形桌面。Ctrl+C 或到期后撤销。关闭后在服务器设置中移除此临时电脑。再次启动需要新配对码。

```bash
(cd /path/to/nyx/apps/android && "$GRADLE_HOME/bin/gradle" --no-daemon testReleaseUnitTest assembleDeveloper)
node apps/desktop/scripts/developer.mjs https://nyx.example /path/to/nyx 30
```

### 第一次开发

在主 Bot 输入框选择「项目任务」，确认电脑、项目和提交。可以试「给 Android 下载链接补一个回归测试，确保子路径不会被识别成下载页」。关掉面板可以继续聊天。修改指令会停止旧版本，从同一提交的干净副本重新执行。离线时保留状态，仅核对回执。超过 60 秒没有服务器续约，电脑会中止进行中的任务。如果显示未收到回执，请先检查原电脑，确认后才重新提交。

任务仅接受 Android 源码、资源和单元测试的补丁。在首次授权前检查仓库中已提交的内容。Codex 可能把相关代码发送给模型服务，并使用其标准工作区写入沙箱。它仍然是本机的 CLI，建议用独立的 Linux 用户运行，工作区写入限制无法保证其他本机文件的读取隔离。构建使用另一层 Bubblewrap 隔离。不要在执行环境放正式签名密钥。

完成后查看修改前后测试结果，打开「审阅补丁」，可下载 APK 和 Git 补丁。核对 SHA-256。应用前确保目录干净、提交与回执一致，使用 `git apply --check Nyx-Developer.patch`，审阅通过后才执行 `git apply Nyx-Developer.patch`。Nyx 不自动合并或推送。回执和文件在服务端保留约 24 小时，不随 Nyx 备份迁移。撤权会终止运行，已经下载的文件仍由持有者管理。

测试包名为 `os.nyx.android.developer`，桌面数据单独放在 Nyx Developer 目录。每个执行端保留自己的测试签名，默认放在 `~/.local/state/nyx-developer`，遵循 XDG_STATE_HOME，可用 NYX_DEVELOPER_STATE 指定父目录。换电脑或删除测试签名后，Android 可能要求先卸载原测试包。请保护测试签名。不同签名的 APK 无法互相覆盖。正式应用和正式签名不参与。

## English

Start the Linux server using the first command block with Node.js 24 and unzip. Preserve relative symlinks. Use a separate test home. Sign in with a password and TOTP. On later starts keep the same environment and run only the last line. Stop with Ctrl+C. For a phone on another network, use a trusted HTTPS domain with a reverse proxy to loopback, preserve the request origin and enable WebSocket upgrades on `/nyx/computer`. Keep port 3080 private.

Use a trusted Linux PC or the Linux server host as your worker. Install Git, tar, Bubblewrap with user namespaces, Codex CLI, JDK 21, Android SDK 37 with Build Tools 37.0.0 and Gradle 9.9.4. Set JAVA_HOME, ANDROID_HOME, GRADLE_HOME and GRADLE_USER_HOME. Warm the dependency cache using the first line of the second command block in a reviewed Nyx checkout. Sign in locally with `codex login` and confirm with `codex login status`. Developer jobs use the worker's ChatGPT allowance with GPT-6.3 Astra Medium. Configure chat separately.

Enable computer control and coding agents under Settings → Capabilities, allow device access and pair a computer. Launch the AppImage with these environment variables and an unlocked desktop keyring. Select **Allow Nyx project** in the tray, verify the server, repository and commit, then grant 30 minutes. For a headless worker, run the second command in the second block in the extracted server directory. Enter a fresh six-digit pairing code. This project-only worker uses one outbound connection. Stop with Ctrl+C, then remove the temporary computer in Settings.

In the main Bot select **Project tasks**, verify the target and describe one Android change. Keep chatting while work continues. Replacing instructions restarts from the pinned commit and invalidates the old revision. Losing contact never reroutes or automatically dispatches the task again. A worker without a lease renewal for 60 seconds cancels running work. Check the original machine before retrying a task with an unknown outcome.

Only approve trusted servers and reviewed repositories. Codex can send project content to its service. Its workspace-write sandbox limits writes and does not guarantee private host files cannot be read. Use a dedicated OS user and keep release keys elsewhere. Offline Gradle runs separately in Bubblewrap. Only Android sources, resources and unit test changes are accepted. Review the patch and test results before applying it to a clean checkout of the same commit. Verify the download hashes, use `git apply --check Nyx-Developer.patch` then manually apply the reviewed patch. There is no automatic merge or push. Server receipts, patches and test APKs expire after about 24 hours and are excluded from Nyx backups. Revoking a grant cannot recall earlier downloads.

The test APK uses `os.nyx.android.developer` and a per-worker test signing identity under `~/.local/state/nyx-developer` by default. Changing test identities may require uninstalling the older test APK and losing its local data. The AppImage uses the Nyx Developer data directory. Neither uses your production identity.

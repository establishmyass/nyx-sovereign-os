# Nyx Developer

## 中文

在主 Bot 中提出跨模块开发任务，Nyx 在你指定的 Linux 电脑上修改一份已提交代码的副本，执行检查并交回补丁。你可以在手机上看差异、提出修改意见，或在原仓库的独立分支里复验。任务不会改动工作区，也不会自动合并、推送或发布。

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

### 准备一台执行端

在你信任的 Linux 电脑或服务器主机上准备 Git、tar、Bubblewrap（需要非特权用户命名空间）、Node.js 24、pnpm 11.28.5、Codex CLI。选择完整的 Nyx Git 根目录。可以直接解压随内测版提供的 `Nyx-Developer-project.zip`，保留隐藏的 `.git`。这是带一个本地提交的项目副本，没有远程仓库。普通源码 ZIP 不含 Git 元数据。

在项目根目录运行以下命令。先审阅准备授权的提交，检查没有密钥和私人文件。执行端只读取授权时选定的提交，未提交的修改不会进入任务。依赖应与该提交的锁文件一致。

```bash
git status --short --branch
git rev-parse HEAD
pnpm install --frozen-lockfile --ignore-scripts
(cd apps/desktop && pnpm install --frozen-lockfile --ignore-scripts)
codex login
codex login status
```

- 项目任务使用本机已登录的 ChatGPT 账户和 GPT-6.3 Astra Medium。每次开始、重做或发出修改意见会消耗该账户额度。不要上传登录文件。主 Bot 的普通聊天可以单独配置模型。
- 只有改动 Android 时才需要 JDK 21、SDK 37、Build Tools 37.0.0 和 Gradle 9.9.4。设置 JAVA_HOME、ANDROID_HOME、GRADLE_HOME 和 GRADLE_USER_HOME，先在可信的项目根目录运行一次 `(cd apps/android && "$GRADLE_HOME/bin/gradle" --no-daemon testReleaseUnitTest assembleDeveloper assembleReleaseAndroidTest)`，为断网检查准备依赖。也支持用 NYX_ANDROID_KIT 指向含 jdk、sdk、gradle-9.9.4 和 gradle-cache 的目录。
- 改 Go 组件时需 Go 1.26。若桌面启动器找不到本机 Node 或 Go，可用 NYX_NODE_BINARY 和 NYX_GO_BINARY 指定可信的可执行文件绝对路径。授权时避免使用含有私密文件的系统账户。Codex 可能将相关源码发送给模型服务，工作区写入限制不能保证本机其他文件完全不可读。
- 在服务器设置中打开电脑操作和编程助手，允许使用设备。执行端到服务器只需出站 HTTPS 和 WSS。两种接入方式任选一种。

**桌面方式**　在继承上述环境的终端中执行 `chmod +x Nyx-Developer-x86_64.AppImage && ./Nyx-Developer-x86_64.AppImage`。在设置 → 电脑中配对，保持系统密钥环解锁。在 Nyx 托盘选择「授权 Nyx 项目」，选 Git 根目录，核对服务器和提交。默认授权 30 分钟。托盘随时可以撤销。

**仅项目方式**　在 Linux 电脑上解压 Server ZIP，从解压的 Server 目录运行下方命令。将地址和路径替换为实际值，按提示输入新配对码。该进程只接受项目任务。最后一个参数是授权时长，允许 1–60 分钟。Ctrl+C 或到期撤权，在服务器设置中移除临时电脑。再次启动需要新配对码。

```bash
node apps/desktop/scripts/developer.mjs https://nyx.example /path/to/Nyx-Developer-project 30
```

### 如何协作

在主 Bot 的「项目任务」中给出目标，例如「中英文混合搜索时，经常找不到我之前说的那句话」。你可以关掉面板继续聊天。不会自动提交代码。

| 工作方式 | Nyx 会做什么 | 本次调用 |
|---|---|---|
| 交给 Nyx 独立推进 | 生成初稿、检查，再开一个独立上下文找反例。可以修正一次，改动后重新验证。若补丁没变就沿用原检查 | 最多两次 Codex |
| 一起工作 | 生成初稿并检查，交给你审阅。需要调整时再给反馈 | 一次 Codex |

这两种方式使用同一模型。不同上下文也可能同时漏掉问题。补充要求或改向时也可以切换工作方式。改向和后续反馈会重新消耗本机账户额度。旧执行端不提供独立复查选项。

1. 在主 Bot 选择「项目任务」，核对设备、项目、提交和到期时间。例如「让服务器返回任务最近一次进度的时间，在 Web 端用中英文显示，并补测试」。关闭面板能继续聊天。相同设备同一时间只执行一个开发任务。
2. 在主对话点「停止任务」可立即发出停止请求，等待电脑确认时不要当成已停止。在任务卡片点「补充要求」会保留原目标，停止本轮并重新调用模型。若原电脑已保存本轮完整草稿，则在这份临时草稿上继续，可能尚未通过验证。还没保存时会合并指令重新开始。「修改指令」会替换原指令并丢弃本轮修改。若是追改已完成的补丁，起点仍为那份父补丁。断线后只核对回执，不自动重发或转派。若服务器超过 60 秒没有续约，执行端会中止运行中的任务。未收到回执时先检查原电脑。
3. 在「检查详情」核对修改前后结果，点「审阅补丁」。任务根据实际变更选择检查。检查通过后提供补丁。涉及 Android 时才同时交付测试 APK。对于搜索实现和相应测试的修改，另有来自执行端的固定反例。原版和补丁都通过只说明未复现。新任务的回执标明工作方式和复查结果。通过「验收回执」可下载 JSON，包含基线提交、模型、检查结果和文件摘要，省略指令、笔记、文件内容和设备信息。
4. 如需进一步修改，点「继续修改」。执行端从这份已验证补丁继续，新任务绑定原授权、提交、任务 ID、修订号和补丁摘要。原任务仍可下载。当前授权在内存中保留最近 4 份已完成补丁，授权过期、撤销或执行端重启后缓存失效。重新授权无法恢复旧缓存。如需保留改动，请下载并审阅补丁，按下一步应用并提交后，授权新提交并开始新任务。新补丁包含本轮和之前保留的全部改动，只需应用最终选中的一份。
5. 检查 SHA-256。在与回执相同的干净提交上用 `git apply --check /path/to/Nyx-Developer.patch` 复验，审阅后用 `git apply /path/to/Nyx-Developer.patch` 应用。检查和确认合并仍由项目负责人控制。提交后重新授权，新任务才会基于新提交。

| 改动 | 执行端实际检查 |
| --- | --- |
| Server 和 Agent Core | 编译工作区，运行涉及包的 Vitest。CLI 默认选 app、abilities、coding、goals，加上本次改动的测试文件 |
| Web | 编译工作区，检查前端类型并执行 Web 测试 |
| Desktop | 检查桌面类型并运行 Node 单元测试 |
| Android | 运行单元测试，改动后构建、验证并签署 Developer APK。设备测试源码有改动时另编译设备测试包 |
| Go 出口服务 | 断网运行 go test |
| 文档和辅助脚本 | 文档非空和脚本语法检查，不会执行安装或发布操作 |

改动多个模块时合并检查。类型检查与单元测试不替代设备实测。构建在独立 Bubblewrap 环境中运行，仅读取本机准备的工具和依赖。CI、签名、机密、依赖清单和构建配置需要单独审阅。补丁上限 2 MiB，测试 APK 上限 64 MiB。Server 保留回执和产物约 24 小时，不随常规备份迁移。撤权无法收回已下载文件。测试包名是 `os.nyx.android.developer`。每个执行端使用独立测试密钥，默认存放在 `~/.local/state/nyx-developer`，可通过 NYX_DEVELOPER_STATE 指定父目录。不同测试签名不能覆盖安装，请保留测试密钥并把正式签名放在其他环境。

## English

Use the first shell block for a Linux server with Node.js 24. Keep port 3080 on loopback, set up a password and TOTP and publish through your own trusted HTTPS reverse proxy with WebSocket upgrades on `/nyx/computer`. On subsequent starts keep the same environment and use the last command. Ctrl+C stops the server. Install the test APK on the phone. The phone is a client.

Use a trusted Linux machine as the worker. Install Git, tar, Bubblewrap with user namespaces, Node.js 24, pnpm 11.28.5 and Codex CLI. Run the second shell block in the Git root of a reviewed Nyx checkout. The optional Developer project ZIP includes a single commit and no remotes. Keep its hidden .git directory. Match the installed dependencies to the lockfiles. Uncommitted edits stay out of tasks. The worker uses its signed-in ChatGPT allowance with GPT-6.3 Astra Medium. Chat is configured separately. Each start, restart or review request uses the account allowance.

For Android changes only, set JAVA_HOME, ANDROID_HOME, GRADLE_HOME and GRADLE_USER_HOME for JDK 21, SDK 37 with Build Tools 37.0.0 and Gradle 9.9.4. Warm the Gradle dependency cache by running testReleaseUnitTest, assembleDeveloper and assembleReleaseAndroidTest once in apps/android. Go changes require Go 1.26. NYX_NODE_BINARY and NYX_GO_BINARY can point to trusted local executables.

Enable computer control and coding agents, and allow devices. Launch the executable Linux AppImage with these environment variables, pair with an unlocked desktop keyring, and choose **Allow Nyx project** in the tray. Check the server and commit. Grant 30 minutes and revoke at any time. Alternatively run the last shell block from an extracted Server ZIP on the worker with your HTTPS origin, Git root and 1–60 minute lifetime. Enter a fresh six-digit pairing code. This outbound worker only handles project jobs. Stop with Ctrl+C and remove the temporary computer from Settings.

Choose **Project tasks** in the main Bot. Confirm the machine and revision. Describe the goal and keep chatting. **Let Nyx work independently** runs checks and uses a fresh context of the same model to look for counterexamples, with one possible correction and recheck. Unchanged patches reuse their checks. This takes up to two Codex calls. **Work together** runs one call and checks the draft before handing it back. Both modes leave adoption to you. New instructions and follow-up jobs can use additional calls.

**Stop task** sends a priority request from chat. Wait for computer confirmation. **Add direction** stops this run, keeps its goal and starts a new revision using the most recent saved draft if available. This draft might not have passed checks. You can switch work modes when steering or replacing an instruction. **Edit instructions** replaces the request, discards current edits and starts over from the original base or parent patch. Disconnects never automatically replay or reroute a task. An active worker loses its lease after 60 seconds without renewal. Check the original computer before retrying an unconfirmed job.

Receipts for assisted jobs include the selected mode and, when applicable, the independent review outcome. For changes to chat search or its tests, the worker runs the same fixed bilingual counterexamples on both versions. Two passes do not prove the bug was reproduced.

**Checks** shows the results for the actual modified modules. Server, Agent Core and Web run a workspace build and affected package tests. CLI defaults to four suites and any changed spec files. Web includes frontend type checks. Desktop runs type checks and Node tests. Android changes run unit tests and produce a test APK. Go runs offline tests. Documentation and scripts receive file and syntax checks. Build policy, dependency, signing and CI changes stay outside this path. Tests run offline under Bubblewrap. Review production and device behavior independently.

**Receipt** downloads a JSON record of the base, model, checks and artifact hashes without prompts, file contents or machine identifiers. Changes to Android instrumentation tests also compile the device test package. They still need a device run.

**Review patch** displays the proposed diff. **Request changes** starts a separate task from the verified patch on the original grant. The worker holds the last four completed patches in memory until expiry, revocation or worker exit. A new grant cannot restore the old cache. To keep the changes after cache loss, download, review, apply and commit the patch, then authorize that commit for a new task. The new patch from **Request changes** is cumulative. Apply only one reviewed patch to a clean matching checkout using git apply --check first. No automatic merge or push occurs. Reauthorize after committing a new base.

Codex may send code to its service. Its workspace-write restrictions cannot guarantee full host read isolation. Use a dedicated account without release keys. The server keeps private artifacts for about 24 hours, excluding them from standard backups. The per-worker test signing identity under ~/.local/state/nyx-developer must be retained for in-place Android test updates. Different signers may require a fresh install. Previously saved downloads remain after revocation.

# Agent 一键安装与托管管理

控制台支持在「Agents」页将已核实官方 npm 包的 CLI Agent 一键安装到可写托管目录，并支持更新、安全卸载、任务取消与有界日志查看。

## 托管目录与隔离原则

- **托管安装目录**：`${TRIM_PKGVAR}/managed-agents/<agentId>/`（非 root 可写，随应用升级/重装保留）。
- **包装脚本目录**：`${TRIM_PKGVAR}/bin/<agent.cmd>`（安装成功后自动生成 0700 包装脚本供 Orca 发现，卸载托管安装时同步清理）。
- **登录态与配置目录**：`${TRIM_PKGVAR}/agents/<agentId>/`（卸载托管安装时**保留**，不会删除账号配置与登录态）。
- **原子更新与回滚**：安装/更新均先写入 `.tmp-<agentId>-*` 临时目录，校验可执行文件与版本后再原子替换；失败或取消不会破坏原有可用托管版本。
- **卸载保护**：仅允许卸载控制台托管安装目录内的文件，不会修改或删除任何外部目录或用户配置/登录态。
- **纯托管策略**：控制台不扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，不接受非托管外部路径或 `homeMode: "reuse"`。旧版升级时会自动备份原配置为 `settings.json.pre-managed.bak`（`0600`），停用外部 shim 并保留原有中转站/模型配置，待点击「一键安装」后无缝沿用。

## 前置条件

- 控制台需能访问 `npm`（推荐在飞牛应用中心安装 Node.js 22/24；自动探测 `PATH`、`/var/apps/nodejs_v24/target/bin`、`/var/apps/nodejs_v22/target/bin`）。
- **代理行为**：GitHub 下载与更新（`ghProxy`）继续保留 `http://`、`https://` 与 `socks*://`（`socks4` / `socks4a` / `socks5` / `socks5h`）代理支持；npm 安装任务仅复用 `http://` / `https://` 代理环境变量，检测到 `socks*://` 代理时会跳过向 npm 环境注入 SOCKS 代理变量并输出警告，建议改用 HTTP/HTTPS 代理或配置下方 npm 镜像源。
- **npm 镜像源（高级设置）**：可在「设置 → 网络与更新源 → 高级设置 · npm 镜像源」中选择官方默认（`https://registry.npmjs.org/`）、npmmirror（阿里云）、腾讯云镜像、华为云镜像或自定义 URL（仅允许 `https://`，已拒绝明文 `http://`、空格、控制字符、查询参数、锚点、URL 凭据及 loopback/链路本地/云元数据主机；局域网私有地址自建镜像仍可使用）。旧配置中若存在明文 `http://` 或无效值，启动加载时会记录警告并回退至官方默认源。安装/更新未显式传 `registry` 时默认使用已保存镜像源；显式传入 `registry`（含空串）时按显式值覆盖。支持一键恢复官方默认。镜像源仅加速 npm 包元数据与下载；含原生二进制下载脚本的 Agent 或登录仍可能依赖网络/代理设置。
- 磁盘可用空间低于 512 MB（并发任务各自预留一份）时拒绝新安装/更新；无法确认可用空间时同样拒绝（fail-closed）。npm 缓存为每任务独立目录、任务结束即清理；仍请为新旧版本与原生二进制解压预留空间。

## 首次启动与版本校验

安装或更新时，npm 完成后会对临时目录中的新版本执行一次 `--version`，最多等待 30 秒。Kilo 首次加载较大的原生二进制，Grok 首次解压并启动原生二进制，在 NAS 上都可能较慢。超时会终止探针进程组，清理临时安装目录并保留旧版本，不自动重试。

npm 安装子进程（含 lifecycle scripts）与安装探针使用一次性空 HOME（`.tmp-home-<agentId>-*`，任务结束清理），减少误读真实 HOME 的机会。临时 HOME 不是权限沙箱，同一用户运行的脚本仍可通过绝对路径读取凭据和访问代理环境变量；仅托管 Grok 的探针因需解压到 `HOME/.grok/bin` 而复用 `${TRIM_PKGVAR}/home`，请确认应用用户能写入并执行其中文件。运行时检测时只有托管 Kilo 和 Grok 的 `--version` 最多等待 30 秒，其他托管候选仍为 5 秒。

## 安全边界

- 所有安装接口均沿用控制台管理员鉴权（统一网关或 TCP 会话）与 CSRF 同源校验。
- 严格白名单校验 `agent` ID、`action`（`install` / `update` / `uninstall`）与可选 `registry` URL（仅允许 `https://`，拒绝明文 `http://`、空格、控制字符、查询参数、锚点与 URL 凭据）。
- **npm lifecycle scripts 最小放行**：默认对 17 个官方 npm 包启用 `--ignore-scripts`；仅白名单内 3 个必须执行 `postinstall` 的包（`claude`、`opencode`、`amp`）允许执行脚本。未传 `--ignore-scripts` 时 npm 同时会允许传递依赖执行 lifecycle scripts，任务日志与 UI 会显示明确中文风险提示，请仅从可信 HTTPS 源安装（其中 `opencode` 的 `postinstall` 还可能二次调用 `npm` 拉取平台包）。
- 外部命令仅使用 `spawn` 参数数组（禁用 shell 拼接）。
- 同一 Agent 同一时间仅允许一个任务，全局最多 2 个并发任务。支持手动取消，npm 安装阶段默认 180 秒超时，随后的版本校验单独计时。
- 任务日志经过 ANSI 清洗、密钥脱敏，并限制最多 250 行 / 32 KB。
- 对暂未接入校验托管、依赖 Python/uv 或无官方 CLI 包的 Agent，控制台**不自动执行未校验的远程脚本**，明确标注「暂不支持托管安装」并按原因分类说明；若官方提供参考命令，仅在折叠区以只读方式展示并附复制按钮与「不会被本控制台识别、扫描或接管」提示，不提供执行入口。

## 支持情况一览（28 种）

### 支持一键安装（23 种：官方 npm 包 20 种 + 官方校验发行包 3 种）

#### 官方 npm 包（20 种）

| Agent | npm 包 | 托管可执行名 | 备注 |
|---|---|---|---|
| Claude Code (`claude`) | `@anthropic-ai/claude-code` | `claude` | 官方 npm 包；白名单放行 `postinstall`（同时允许传递依赖执行脚本） |
| DeepSeek Harness (`dsh`) | `@deepseek-ai/dsh` | `dsh` | 依赖 Node.js，默认 `--ignore-scripts` |
| Codex (`codex`) | `@openai/codex` | `codex` | 含平台原生二进制，默认 `--ignore-scripts` |
| OpenCode (`opencode`) | `@opencode/cli` | `opencode` | 白名单放行 `postinstall`（可能二次调用 `npm` 拉取平台包，同时允许传递依赖执行脚本） |
| Gemini CLI (`gemini`) | `@google/gemini-cli` | `gemini` | 官方 npm 包，默认 `--ignore-scripts` |
| Qwen Code (`qwen`) | `@qwen-code/qwen-code` | `qwen` | 官方 npm 包，默认 `--ignore-scripts` |
| Kimi CLI (`kimi`) | `@moonshot-ai/kimi-code` | `kimi` | 建议 Node.js >= 22.19，默认 `--ignore-scripts` |
| Grok CLI (`grok`) | `@xai-official/grok` | `grok` | xAI 官方发布，默认 `--ignore-scripts` |
| Amp (`amp`) | `@ampcode/cli` | `amp` | 官方 npm 包；白名单放行 `postinstall`（同时允许传递依赖执行脚本） |
| Droid (`droid`) | `@factory/cli` | `droid` | Factory 官方 CLI，默认 `--ignore-scripts` |
| Pi (`pi`) | `@earendil-works/pi-coding-agent` | `pi` | 默认 `--ignore-scripts`，建议 Node.js >= 22.19 |
| oh-my-pi (`omp`) | `@oh-my-pi/pi-coding-agent` | `omp` | 官方 npm 包，默认 `--ignore-scripts` |
| GitHub Copilot CLI (`copilot`) | `@github/copilot` | `copilot` | GitHub 官方 CLI，默认 `--ignore-scripts` |
| Devin CLI (`devin`) | `devin` | `devin` | CognitionAI 官方 npm 包，经 `optionalDependencies` 分发 Linux x64/arm64 原生二进制，默认 `--ignore-scripts`（解包约 264–294 MB） |
| Kilo Code (`kilo`) | `@kilocode/cli` | `kilo` | 官方 npm 包，默认 `--ignore-scripts` |
| Cline (`cline`) | `cline` | `cline` | 官方 npm 包，默认 `--ignore-scripts` |
| Continue (`continue`) | `@continuedev/cli` | `cn` | 自动生成 `continue` 包装脚本，默认 `--ignore-scripts` |
| CodeBuddy (`codebuddy`) | `@tencent-ai/codebuddy-code` | `codebuddy` | Node.js >= 18.20，默认 `--ignore-scripts` |
| Command Code (`command-code`) | `command-code` | `cmd` | 建议 Node.js >= 22，自动生成 `command-code` 包装脚本，默认 `--ignore-scripts` |
| Auggie (`augment`) | `@augmentcode/auggie` | `auggie` | 官方 npm 包，默认 `--ignore-scripts` |

#### 官方校验发行包（3 种，强制 HTTPS + SHA-256，无需 Node.js）

| Agent | 渠道 | 来源 / 固定版本 | 托管入口 | 备注 |
|---|---|---|---|---|
| Goose (`goose`) | `github-release` | `aaif-goose/goose`（最新稳定 Release） | `bin/goose` | 从 GitHub 官方 API 获取 SHA-256 digest（下载可经 HTTPS 镜像加速）；无桌面默认注入 `GOOSE_DISABLE_KEYRING=1` |
| Antigravity (`antigravity`) | `github-release` | `google-antigravity/antigravity-cli`（最新稳定 Release） | `bin/agy` | 从 GitHub 官方 API 获取 SHA-256 digest（下载可经 HTTPS 镜像加速）；要求 glibc >= 2.28 |
| Cursor Agent (`cursor-agent`) | `pinned-tarball` | `downloads.cursor.com`（固定 `2026.12.29-c9d2c23`，核验于 `2026-12-31`） | `dist-package/cursor-agent` | 随发版固化 x64/arm64 官方 SHA-256，禁止重定向与镜像，不解析或执行远程脚本；解包约 504 MB |

### 暂不支持托管安装（5 种）

| Agent | 分类 | 原因 |
|---|---|---|
| Aider (`aider`) | 需 Python / uv | 官方通过 PyPI / Python（`pipx` / `uv`）分发，控制台当前不托管 Python 运行时 |
| Hermes Agent (`hermes`) | 需 Python / uv | 官方提供远程脚本或 PyPI 包（含可选浏览器依赖），控制台当前不托管 Python 运行时，不执行未校验远程脚本 |
| Kiro CLI (`kiro`) | 未接入校验托管 | 官方仅提供滚动远程安装脚本 / ZIP 包（缺少独立静态 SHA-256 清单，要求 glibc >= 2.34） |
| Muse Code (`muse`) | 未接入校验托管 | 官方仅提供远程 shell 安装脚本（无官方 npm CLI 包或公开 SHA-256 校验归档） |
| ZCode (`zcode`) | 无官方 CLI 包 | 上游官方（`zai-org/ZCode`）暂未发布独立官方 npm 或 Linux CLI 二进制包；拒绝第三方社区非官方包 |

### 模型来源与切换

在 Agent 的「中转站 / API 端点」里按站点选择模型，再点击「应用到此 Agent」。同名模型以站点和原始模型 ID 共同确定路由。此处展示已保存的站点目录，协议兼容不等于已验证每个模型可用。站点没有模型时可手动填写 ID。原生账号、用户自配 API 和本地模型仍由对应 CLI 管理。

Codex 的 Responses 接入会为当前绑定站生成本地目录，并在系统和隔离配置里引用它。一个 app-server 同时使用一个活动 provider，换站后请新建会话。不会把其他站点同名模型拼入当前目录。Codex 0.180 不再支持 Chat 协议，使用 Responses 时会排除旧版 Chat 站点。独立 API Key 不代表官方订阅。无自定义 provider、无凭据且 CLI 明确返回未登录时，包装脚本给新建的 app-server 指定空的可见列表。Orca 客户端可能继续保留旧结果或显示探测失败。

DSH、OpenCode、Kilo 和 Pi 读取各自的提供商配置。Claude 使用网关发现。Qwen 绑定 OpenAI 兼容站点后，包装脚本为 ACP 会话提供本站 modelProviders 默认值，并兼容 --list-models。已有系统默认文件或自定义系统路径时跳过默认值注入，用户配置仍优先。CodeBuddy 和通用适配器使用环境变量，模型选择器取决于对应 CLI 及 Orca 的发现接口。控制台的选站功能不保证上游客户端同时展示所有来源，也不会替换用户独立管理的本地目录。

# 原生账号（官方登录）与代理

控制台的每个 Agent 支持两种接入方式：

- **原生账号（官方登录）**：直接使用 Claude Code / Codex 等 Agent 的官方账号，不注入中转站环境变量。需要登录的 Agent（如 Claude、Codex）可在控制台登录，或在 Orca 客户端「设置 → 账户」中管理多个托管账号。
- **中转站 / API 端点**：由「中转站」页面统一配置端点、协议与模型后套用到 Agent（默认模式）。

## 在控制台切换为原生账号

1. 打开「Agents」→ 选择 Agent → 「模型接入」→ 接入方式选择 **原生账号（官方登录）**。
2. 已托管安装后点击「保存配置」。切换时会自动清理该 Agent 之前由中转站注入的环境变量（`ANTHROPIC_*`、`OPENAI_*`、`ORCA_*`、代理与模型相关变量）以及中转站生成的配置文件（Codex `config.toml`、dsh profile 等），保留用户自定义环境变量。
3. 原生账号模式下，包装脚本的 `HOME` 指向 Orca 服务端系统默认目录（`${TRIM_PKGVAR}/home`），与 Orca 客户端「设置 → 账户」中的「系统默认」共享登录态（`home/.claude`、`home/.codex`）。
4. 已切换为原生账号的 Agent 不会被启动时或批量「应用中转站」自动覆盖；只有手动点击「应用到此 Agent」才会切回中转站模式。

## 控制台登录（Claude Code / Codex）

在 Agent 详情页的原生账号面板点击「登录原生账号」：

- **Claude Code**：控制台运行 `claude auth login`，显示官方授权链接；在浏览器完成授权后，把页面显示的授权码粘贴回控制台并提交。
- **Codex**：控制台运行 `codex login --device-auth`，显示 `https://auth.openai.com/codex/device` 与一次性验证码；在浏览器打开并批准后自动完成。
- 登录 / 退出仅作用于 Orca 服务端**系统默认**登录目录，不会删除中转站配置或 Orca 中已添加的其他托管账号。
- 登录失败或取消不会清理已有登录态；错误日志经过脱敏。

其他 Agent 暂不提供控制台登录流程，请在 Orca 终端运行其自带的登录命令；原生模式已自动注入全局代理并移除中转站环境变量。控制台会在原生账号面板显示常用登录方式：

| Agent | 登录方式 |
|---|---|
| OpenCode | `opencode auth login`（可用 `opencode auth list` 查看） |
| Pi | `pi auth login <provider>` / `pi auth check`（或启动 `pi` 后 `/login`） |
| CodeBuddy | 在目标账号 HOME 的 Orca 终端启动 `codebuddy`，需要登录时输入 `/login` 并选择站点（如 Chinese Site）。已有登录无需重新授权。 |
| dsh | 在 Orca 终端运行 `dsh` 按其提示登录 |
| Gemini / Qwen / Kimi / Grok / Copilot 等 | 按各自 CLI 的官方登录流程（多为会话内 `/login`、`/auth` 或专用 `login` 子命令） |

> Orca 客户端的「设置 → 账户」多账号/用量系统官方仅支持 Claude 与 Codex；其他 Agent 使用各自的账号流程。CodeBuddy 兼容 2.192.0 的扩展凭据路径及旧版路径，只检查非空普通文件的元数据，不解析身份或令牌。发现凭据仍标为登录未核实，缺少文件也不能证明已退出。请以目标 HOME 内的 CLI 状态核对登录，订阅权益以官方账号页面为准。

## 中转站适配说明

不同 CLI 读取模型配置的方式不同，控制台已为下列 Agent 自动生成对应配置；其余 Agent 使用通用 `OPENAI_*` / `ANTHROPIC_*` 环境变量：

- **Claude Code**：`ANTHROPIC_*` 环境变量；
- **DeepSeekRuntime (dsh)**：多 profile `cordis.patch.yml` + 凭据文件；
- **Codex**：`config.toml`（同时写入隔离目录与 Orca 系统默认 `home/.codex`，保留已有 hooks 配置）；
- **OpenCode**：`opencode.json`（同时写入隔离目录与 Orca 系统默认 `home/.config/opencode`，并设置默认模型）；
- **CodeBuddy**：`CODEBUDDY_BASE_URL / CODEBUDDY_API_KEY / CODEBUDDY_MODEL`；
- **Pi**：`models.json`（`orca-gateway` Provider，`openai-completions`/`openai-responses`）+ `settings.json` 默认模型（同时写入 `home/.pi/agent` 与隔离目录）。

## 代理（含 Codex 原生登录）

原生账号登录与运行需要访问官方服务（如 `auth.openai.com`、`claude.ai`），NAS 直连不通时需配置代理：

- 在「设置 → 网络与更新源 → 网络代理」填写（支持 `http://`、`https://`、`socks4://`、`socks4a://`、`socks5://`、`socks5h://`）；该字段与 GitHub CLI（`gh`）、Orca 在线更新共用。
- 留空时自动回退到高级服务端环境变量中的代理，或第一个中转站配置的代理。
- 保存后会立即刷新原生账号 Agent 的包装脚本：登录流程与 Agent 运行进程都会带上 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 等变量；中转站模式的 Agent 仍使用各自中转站的代理设置。
- 使用 SOCKS 代理时，需要 Agent 本身支持 SOCKS（Codex 基于 Rust/reqwest 通常可用）；若某个 Agent 仅支持 HTTP 代理，请改用 `http://` 代理地址。

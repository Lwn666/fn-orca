# Orca for fnOS（飞牛 FPK）

> **非官方第三方应用**：本仓库由第三方开发者封装开源项目 Orca（stablyai/orca，MIT License），
> 与 Orca 官方及各 CLI Agent 厂商无隶属或背书关系。隐私政策见 [docs/PRIVACY.md](docs/PRIVACY.md)，
> 用户条款见 [docs/TERMS.md](docs/TERMS.md)。

把 [stablyai/orca](https://github.com/stablyai/orca) 的 **headless 服务端（orcad）** 封装成飞牛 fnOS 应用（FPK），
并附带一个零依赖的 Web 控制台：

- 纯托管管理 CLI agents：对 23 种 Agent 支持一键托管安装、更新与安全卸载（20 种官方 npm 包，需 Node.js 22/24；3 种官方校验发行包 `goose`、`antigravity`、`cursor-agent`，强制 HTTPS + SHA-256、无需 Node.js），5 种暂不支持托管（不自动执行未校验远程脚本，不扫描其他应用私有目录；详见 [docs/AGENT_INSTALLER.md](docs/AGENT_INSTALLER.md)）；
- 每个 Agent 可选择「原生账号（官方登录）」或「中转站」接入；Claude Code / Codex 可在控制台完成官方账号登录，原生账号运行与登录统一走全局网络代理（详见 [docs/NATIVE_ACCOUNTS.md](docs/NATIVE_ACCOUNTS.md)）；
- 「中转站」：可配置多个中转站与多种协议（Anthropic Messages / OpenAI Chat / OpenAI Responses），填 API 地址和 Key、拉取或手动填写模型后，用「应用到全部」套用到已接入的 Agent；
- 控制台版本与 Orca 服务端版本分开显示，并可直接在控制台内检查/更新 Orca（GitHub Release + SHA-256 校验 + 失败回滚）；
- 统一网关入口（飞牛桌面打开）+ 可选 TCP 直连（默认关闭，密码登录）；
- 配对链接展示与刷新、启停/重启服务端、日志查看、授权说明。

## 架构

```
cmd/main                 生命周期脚本：启动控制台（用 Orca 自带的 Node 运行）
app/server/              官方 Orca 服务端包（orcad + 自带 Node），构建前由脚本下载
app/console/server.mjs   控制台 HTTP 服务 + orcad 子进程守护 + 更新/模板/托管 Agent 管理
app/console/lib/         settings.mjs（设置/会话/迁移）、agents.mjs（托管目录检查/协议/shim）、installer.mjs（npm 托管安装）、relay.mjs（多中转站/连通性测试）、runtime.mjs（服务端目录解析/端口校验）
app/console/public/      控制台前端（零构建，Agents / 中转站 / 配对 / 状态 / 日志 / 设置）
tests/                    node:test 单元与集成测试（不打进 FPK）
app/ui/                  桌面入口配置与图标
config/ manifest wizard/ fnOS 应用包元数据
docs/AUTHORIZATION.md    权限与授权说明
docs/STORE_SUBMISSION.md 飞牛应用商店提审说明模板
THIRD_PARTY_LICENSES.md  上游 stablyai/orca MIT 许可声明
.github/workflows/ci.yml GitHub Actions CI（语法/JSON/权限/测试）
.github/workflows/release.yml 打未签名 FPK 并发布到 GitHub Releases（tag 触发 / 手动触发）
scripts/                 下载官方服务端、签名构建、安全重装脚本
```

- 统一网关 Socket：`${TRIM_APPDEST}/app.sock`，权限 660，入口 `/app/orca-console`，只信网关注入的 `X-Trim-*` 头；
- 控制台进程以应用用户 `orca-console` 运行，守护 `orca-ide serve`（`orcad`），捕获并脱敏 Pairing URL，异常退出自动退避重启；
- 数据目录：`${TRIM_PKGVAR}`（默认 `/vol1/@appdata/orca-console`）保存设置、包装脚本、托管安装目录（`managed-agents`）、agents 登录目录、Orca profile（配对身份/设备）；
- 仅申请 `trim.file.sharedAccess` 查询管理员共享授权，`TRIM_API_TOKEN` 仅在控制台后端读取，不传给前端、Orca 或 Agent；包装脚本权限 700（可能包含 API Key）。

## 构建

需要飞牛 `fnpack`（fnOS 开发者环境）。

```bash
# 下载官方 Orca 服务端包到 app/server（默认最新版本，可传版本号）
scripts/fetch-orca-server.sh            # 或 scripts/fetch-orca-server.sh 1.4.324

# 正式签名打包（默认，需先配置飞牛开发者证书并通过 fnpack cert status）
scripts/build.sh

# 本地调试未签名包（不可提交官方应用中心）
scripts/build.sh --nosign               # 或 NOSIGN=1 scripts/build.sh
```

控制台默认打开 **Agents**。通过顶部导航进入 **中转站**、**配对**、**状态**、**日志** 或 **设置**。安装：应用中心 → 手动安装 → 选择 `orca-console.fpk`；或设备上 `appcenter-cli install-fpk -e <env> orca-console.fpk`。

「配对」页的链接默认隐藏，可直接复制。若剪贴板不可用，点「显示链接」手动选择复制。链接等同于密码，请勿外传。

在「Agents」中选择 Agent，桌面右侧直接编辑，手机点入详情后可返回列表。每个 Agent 的草稿分别保留在当前页面，刷新或关闭前请保存。名称下的提示只引导到操作位置，不会代为安装、登录或发出模型请求。

1. 点「一键安装」。安装成功不等于已登录；检查失败时先看安装条件和日志。
2. **使用官方账号**：选择「原生账号」，点「保存配置」，按页面提示登录。离开授权页再返回时会重新确认进行中的登录。显示「未核实」时请刷新登录状态，不必反复登录。
3. **使用中转站**：填写连接资料，拉取并选择模型或手动填 ID。拉取失败保留原选择，目录可读不代表模型能调用。「仅保存」是回车的默认操作；批量同步另需确认。回到 Agent 核对站点和模型，点「应用到此 Agent」。环境变量仍用「保存配置」。
4. 「模型测试」和「探测协议」会向所选站点发请求，可能计费，按需操作。服务端的配对地址、监听地址、环境变量与控制台访问策略在「设置」中分别保存。

升级请使用应用中心升级，或在控制台「状态 → Orca 服务端更新」里在线更新 Orca 服务端（更新包写入可写数据目录 `${TRIM_PKGVAR}/server`，不修改安装目录 `${TRIM_APPDEST}/server`）。在线更新默认优先使用公共 GitHub 镜像源，失败自动回退 GitHub 官方直连；可在「设置 → 网络与更新源」配置 `http://` 或 `socks5://` 代理与自定义镜像前缀，镜像仅加速下载。最新版本与平台 SHA-256 从 GitHub 官方获取，可走代理，无法核验则停止更新。
提审上架材料与审核说明模板见 [docs/STORE_SUBMISSION.md](docs/STORE_SUBMISSION.md)。

## 版本

- **控制台版本**：`app/console/server.mjs` 中的 `CONSOLE_VERSION`（随 FPK 更新）；
- **Orca 服务端版本**：读取当前生效服务端目录的 `VERSION`（优先可写数据目录 `${TRIM_PKGVAR}/server`；若随包 `app/server` 版本严格更高则使用随包内置版本），可在控制台内单独更新；
- **FPK 包版本**：`manifest` 中的 `version`。`scripts/build.sh` 会校验 `manifest` 的 `version` 与内置 `app/server/VERSION` 均为合法版本号，两者不一致时默认仅警告（FPK 可独立迭代），仅在设置 `STRICT_VERSION_MATCH=1` 时强制要求一致；发布前请同步更新 `manifest` 中的 `changelog`；
- **目标平台**：`manifest` 默认面向 `x86`（`scripts/fetch-orca-server.sh` 与控制台在线更新同时支持 `arm64`，构建 ARM 包时需同步修改 `manifest` 中的 `platform`）。

## 测试与 CI

零依赖，使用 Node 内置测试运行器：

```bash
node --test tests/*.test.mjs
```

GitHub Actions（`.github/workflows/ci.yml`）在主线推送与面向主线的 PR 上检查 JS/Shell 语法、JSON、`cmd/` 与 `scripts/` 可执行位并运行默认测试；另外在临时目录准备 Playwright，用离线接口验证桌面和手机尺寸的控制台。详见[维护手册与验收门槛](docs/MAINTENANCE.md)。包含真实 Orca 程序的模拟网关和真机验证另行执行，不能互相替代。

## 权限与授权

手机可在控制台「设置 → 新工作区目录」选择已授权文件夹，详见[手机设置与验收步骤](docs/AUTHORIZATION.md#用手机设置-nas-新工作区目录)。保存仅支持上游 1.4.327，需短暂重启服务，不迁移已有工作区。

控制台以应用用户 `orca-console` 运行（`run-as: package`），仅采用纯托管模式管理 CLI Agent，不扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，也无需执行 `setfacl` 授权其他应用私有目录。详见 [权限与隔离说明](docs/AUTHORIZATION.md)。

## 安全说明

- 配对链接等同于密码，只在已鉴权的控制台页面展示，日志中脱敏；
- TCP 直连默认关闭，开启前必须设置访问密码（PBKDF2-SHA256 摘要，登录令牌只存 SHA-256）；
- 中转站配置会把 API Key 写入应用数据目录的 settings.json / 包装脚本 / dsh 凭据文件（均仅属主可读）；opencode.json 只写入指向环境变量名的 `{env:...}` 引用，不包含明文 Key；
- Orca 端口仅建议在局域网或 Tailscale 内使用，不要直接暴露公网。

## 上游与许可

Orca: <https://github.com/stablyai/orca>（MIT License）。本仓库是第三方 fnOS 打包与控制台实现，上游许可声明见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。

### 个人网页工作区（默认关闭）

Linux x64 / Orca 1.4.327 配套包可在飞牛 HTTPS 控制台「配对 → 启用个人网页工作区」一次保存。以后点「打开工作区」或「返回工作区」。仅适用于本人专用浏览器和可信同源应用。启用设置跨重启保留，网页会话有时限。详见[构建、信任边界与使用说明](docs/WEB_WORKSPACE.md)。

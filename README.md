# Orca for fnOS（飞牛 FPK）

把 [stablyai/orca](https://github.com/stablyai/orca) 的 **headless 服务端（orcad）** 封装成飞牛 fnOS 应用（FPK），
并附带一个零依赖的 Web 控制台：

- 自动探测 NAS 上已安装的 CLI agents（Claude Code、DeepSeek Harness、Codex、OpenCode、Hermes、Pi 等 28 种），生成包装脚本接入 Orca；
- 未识别到的 agent 可手动选择类型和路径接入；
- 「中转站配置（多站 / 多协议）」：可同时配置多个中转站与多种协议，填写 API 地址和 Key、拉取或手动填写模型后，可通过「保存并同步」或卡片上的「默认应用到全部」套用到已接入的 Agent；
- 控制台版本与 Orca 服务端版本分开显示，并可直接在控制台内检查/更新 Orca（GitHub Release + SHA-256 校验 + 失败回滚）；
- 统一网关入口（飞牛桌面打开）+ 可选 TCP 直连（默认关闭，密码登录）；
- 配对链接展示与刷新、启停/重启服务端、日志查看、授权说明。

## 架构

```
cmd/main                 生命周期脚本：启动控制台（用 Orca 自带的 Node 运行）
app/server/              官方 Orca 服务端包（orcad + 自带 Node），构建前由脚本下载
app/console/server.mjs   控制台 HTTP 服务 + orcad 子进程守护 + 更新/模板/Agent 探测
app/console/lib/         settings.mjs（设置/会话/迁移）、agents.mjs（探测/协议/shim）、relay.mjs（多中转站/连通性测试）、runtime.mjs（服务端目录解析/端口校验）
app/console/public/      控制台前端（零构建，工作台 / Agents 与中转站 / 系统与日志）
tests/                    node:test 单元与集成测试（不打进 FPK）
app/ui/                  桌面入口配置与图标
config/ manifest wizard/ fnOS 应用包元数据
docs/AUTHORIZATION.md    权限与授权说明
docs/STORE_SUBMISSION.md 飞牛应用商店提审说明模板
THIRD_PARTY_LICENSES.md  上游 stablyai/orca MIT 许可声明
.github/workflows/ci.yml GitHub Actions CI（语法/JSON/权限/测试）
.github/workflows/release.yml GitHub Actions 未签名 FPK 发布（tag 触发 / 手动触发，发布到 GitHub Releases）
scripts/                 下载官方服务端、签名构建、安全重装脚本
```

- 统一网关 Socket：`${TRIM_APPDEST}/app.sock`，权限 660，入口 `/app/Orca`，只信网关注入的 `X-Trim-*` 头；
- 控制台进程以应用用户 `Orca` 运行，守护 `orca-ide serve`（`orcad`），捕获并脱敏 Pairing URL，异常退出自动退避重启；
- 数据目录：`${TRIM_PKGVAR}`（`/vol1/@appdata/Orca`）保存设置、包装脚本、agents 登录目录、Orca profile（配对身份/设备）；
- 不读取、不落盘 `TRIM_API_TOKEN`；包装脚本权限 700（可能包含 API Key）。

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

控制台分为 **工作台**、**Agents 与中转站**、**系统与日志** 三个标签页。安装：应用中心 → 手动安装 → 选择 `Orca.fpk`；或设备上 `appcenter-cli install-fpk -e <env> Orca.fpk`。
升级请使用应用中心升级，或在控制台「工作台 → 服务、云账号与版本更新」里在线更新 Orca 服务端（更新包写入可写数据目录 `${TRIM_PKGVAR}/server`，不修改安装目录 `${TRIM_APPDEST}/server`）。
提审上架材料与审核说明模板见 [docs/STORE_SUBMISSION.md](docs/STORE_SUBMISSION.md)。

## 版本

- **控制台版本**：`app/console/server.mjs` 中的 `CONSOLE_VERSION`（随 FPK 更新）；
- **Orca 服务端版本**：读取当前生效服务端目录的 `VERSION`（优先可写数据目录 `${TRIM_PKGVAR}/server`；若随包 `app/server` 版本严格更高则使用随包内置版本），可在控制台内单独更新；
- **FPK 包版本**：`manifest` 中的 `version`。`scripts/build.sh` 会校验 `manifest` 的 `version` 与内置 `app/server/VERSION` 均为合法版本号；两者不一致时默认仅告警（FPK 可独立迭代），仅在设置 `STRICT_VERSION_MATCH=1` 时强制要求一致；发布前请同步更新 `manifest` 中的 `changelog`；
- **目标平台**：`manifest` 默认面向 `x86`（`scripts/fetch-orca-server.sh` 与控制台在线更新同时支持 `arm64`，构建 ARM 包时需同步修改 `manifest` 中的 `platform`）。

## 测试与 CI

零依赖，使用 Node 内置测试运行器：

```bash
node --test tests/*.test.mjs
```

GitHub Actions（`.github/workflows/ci.yml`）会在 push 与 PR 时自动执行 JS/Shell 语法检查、JSON 校验、`cmd/*` 与 `scripts/*.sh` 可执行位检查（`100755`）及单元测试。

## 权限与授权

控制台以应用用户 `Orca` 运行，只能访问它有权限的路径。飞牛「可访问文件」只能选择用户/共享目录，
不能选择 `/vol1/@appdata` 系统目录；接入其他应用内的 agent 需要管理员在 NAS 终端执行只读 ACL，例如：

```bash
sudo setfacl -R -m u:Orca:rX /vol1/@appdata/Harness
sudo setfacl -R -x u:Orca /vol1/@appdata/Harness   # 撤销
```

授权后回到控制台「Agents 与中转站」页点「重新扫描」。Claude Code 等使用中转站时不需要授权应用私有目录，
在「Agents 与中转站」页的「中转站配置（多站 / 多协议）」卡片填写 API 地址和 Key 即可。详见 [docs/AUTHORIZATION.md](docs/AUTHORIZATION.md)
或控制台「Agents 与中转站」页里的「权限与授权说明」折叠块。

## 安全说明

- 配对链接等同于密码，只在已鉴权的控制台页面展示，日志中脱敏；
- TCP 直连默认关闭，开启前必须设置访问密码（PBKDF2-SHA256 摘要，登录令牌只存 SHA-256）；
- 中转站配置会把 API Key 写入应用数据目录的 settings.json / 包装脚本 / dsh 凭据文件（均仅属主可读）；opencode.json 只写入指向环境变量名的 `{env:...}` 引用，不包含明文 Key；
- Orca 端口仅建议在局域网或 Tailscale 内使用，不要直接暴露公网。

## 上游与许可

Orca: <https://github.com/stablyai/orca>（MIT License）。本仓库是第三方 fnOS 打包与控制台实现，上游许可声明见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。

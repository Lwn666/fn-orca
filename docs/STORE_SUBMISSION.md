# 飞牛 fnOS 应用中心提审说明模板

本文档用于向飞牛开发者中心提交 `Orca.fpk` 上架审核时填写审核说明与核对发布材料。

## 1. 上架前构建与自检清单

- [ ] 已配置飞牛开发者签名证书，执行 `fnpack cert status` 正常。
- [ ] 使用 `scripts/build.sh`（默认**正式签名模式**，不加 `--nosign`）生成已签名的 `Orca.fpk`。
- [ ] 已确认 `manifest` 中的 `version` 与内置 `app/server/VERSION` 均为合法版本号（`scripts/build.sh` 默认允许两者不一致，需要强制一致时设 `STRICT_VERSION_MATCH=1`）、`platform` 与内置 Node 二进制架构一致。
- [ ] 包内包含根目录 `LICENSE` 与 `app/THIRD_PARTY_LICENSES.md`（`fnpack` 只自动带根目录 `LICENSE`，`THIRD_PARTY_LICENSES.md` 复制进 `app/` 随包分发，包含上游 `stablyai/orca` MIT 声明）。
- [ ] 已准备真实运行截图（见第 4 节）。

## 2. 提审审核说明（可直接复制提交）

> 本应用为第三方封装的 `stablyai/orca`（MIT License）远程服务端（`orcad`）及配套零依赖 Web 控制台，运行在非 root 应用用户（`run-as: package`）下。
>
> **入口与鉴权**
> - 默认通过飞牛统一网关入口（Unix Socket `${TRIM_APPDEST}/app.sock`，权限 `660`，前缀 `/app/Orca`）免密码访问控制台，仅信任网关注入的 `X-Trim-IsAdmin: true` 头，通过网关 UID 查询共享和个人授权目录并逐项检查可读权限，后端仅在内存中使用 `TRIM_API_TOKEN` 调用飞牛 Socket API，不传给子进程，**无默认账号密码**。
> - 可选的 TCP 直连端口（默认 `6769`）**默认处于关闭状态**；用户在控制台「设置 → 访问与安全」中手动开启前必须设置强密码（PBKDF2-SHA256 摘要，会话令牌仅存 SHA-256，支持单设备/全部设备退出）。
>
> **数据目录与权限声明**
> - 应用运行时数据、设置、会话、配对身份、Agent 包装脚本与在线更新后的 `orcad` 服务端均保存在可写应用数据目录 `${TRIM_PKGVAR}`（`/vol1/@appdata/Orca`），网关 Socket 位于 `${TRIM_APPDEST}/app.sock`，更新不覆盖随包 server，网络请求体可能临时写入系统临时目录。
> - 控制台会自动对 `/vol*/@appdata`、`/vol*/@appcenter` 与 `PATH` 执行**只读探测**以发现本机已安装的 CLI Agent（如 Claude Code、dsh、Codex 等）。应用本身**不执行任何 `sudo` 或提权操作**，不绕过系统 ACL；遇到无权限目录时，仅展示只读 `setfacl` 命令示例供 NAS 管理员自行决定是否在终端执行。
> - 卸载时若用户选择「删除所有数据」，`cmd/uninstall_callback` 按清单清理设置、会话、配对身份、Agent 凭据、日志与 `${TRIM_PKGVAR}/server` 更新目录。
>
> **核心测试路径**
> 1. 安装后从飞牛桌面点击 **Orca** 图标打开控制台（管理员账号），确认默认进入 Agents，再到「状态」查看服务和账号。
> 2. 无需登录外部账号即可查看状态、设置、日志及空 Agent 列表。未安装 CLI 时可手填路径，目录浏览仅限网关授权目录，TCP 入口不提供浏览。GitHub CLI 设备登录需另装 gh，Orca Cloud、模型服务及客户端配对均可跳过。
> 3. 确认「服务状态」中 Orca 服务端处于运行状态，可在「配对」复制桌面/手机配对链接（日志中已自动脱敏）。
> 4. （可选，有测试端点及凭据时）在「Agents」查看已探测的 CLI Agent。在「中转站」点击「新增中转站」配置多个中转站（支持 Anthropic Messages / OpenAI Chat / OpenAI Responses），并通过「应用到全部」同步或在单个 Agent 详情中点击「模型测试」验证连通性。
> 5. 在「设置」确认 TCP 直连默认关闭。在「日志」切换查看 `Orca 服务日志` 与 `控制台日志`。

## 3. 已知特性说明

- **端口说明**：安装向导配置 `port`（默认 `6768`，Orca 服务端）与 `console_port`（默认 `6769`，可选直连端口，默认关闭）；启动脚本与控制台会校验两者不能相同。
- **在线更新说明**：控制台内的「检查更新 / 立即更新」通过 HTTPS 查询 GitHub 官方最新版本，包下载优先自定义及公共镜像，失败回退官方。可配置 HTTP/SOCKS 代理访问 GitHub。仅接受官方对应版本和架构的 SHA-256，核对解包 VERSION，校验失败保留旧服务；验证后从临时目录移入 `${TRIM_PKGVAR}/server` 并原子替换（失败自动回滚到旧版或随包内置版本）。
- **网络建议**：Orca 服务端端口与可选 TCP 直连端口仅建议在局域网或 Tailscale 内网中使用，请勿直接暴露公网。

## 4. 商店截图清单（需真实运行截图）

请准备以下真实界面截图（严禁占位图或设计稿）：

1. **配对 / 状态**：分别展示默认隐藏的配对链接、服务端状态和账号。
2. **Agents / 中转站**：分别展示 CLI Agent 列表与共享端点的协议、模型及绑定情况。
3. **Agent 详情**：展示 CLI 路径浏览、登录态/隔离模式、环境变量掩码与模型连通性测试结果。
4. **设置 / 日志**：展示「访问与安全」（TCP 默认关闭状态）及 `Orca 服务日志 / 控制台日志` 分段切换。
5. **移动端 / 窄屏视图（可选）**：展示 手机列表与详情返回操作。

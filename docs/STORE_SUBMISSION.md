# 飞牛 fnOS 应用中心提审说明模板

本文档用于向飞牛开发者中心提交 `orca-console.fpk` 上架审核时填写审核说明与核对发布材料。

## 1. 上架前构建与自检清单

- [ ] 已配置飞牛开发者签名证书，执行 `fnpack cert status` 正常。
- [ ] 使用 `scripts/build.sh`（默认**正式签名模式**，不加 `--nosign`）生成已签名的 `orca-console.fpk`。
- [ ] 已确认 `manifest` 中的 `version` 与内置 `app/server/VERSION` 均为合法版本号（`scripts/build.sh` 默认允许两者不一致，需要强制一致时设 `STRICT_VERSION_MATCH=1`）、`platform` 与内置 Node 二进制架构一致。
- [ ] 飞牛开发者中心「注册包名」与 `manifest` 的 `appname` 一致：`orca-console`（应用名称填写 `Orca 控制台（非官方）`，即 `display_name`；商店列表须可见非官方声明）。
- [ ] 包内包含根目录 `LICENSE` 与 `app/THIRD_PARTY_LICENSES.md`（`fnpack` 只自动带根目录 `LICENSE`，`THIRD_PARTY_LICENSES.md` 复制进 `app/` 随包分发，包含上游 `stablyai/orca` MIT 声明）。
- [ ] 已准备真实运行截图（见第 4 节，**现有截图已过期，提审前必须真机重截**）。
- [ ] 隐私政策与用户条款已随提审材料提供（`docs/PRIVACY.md`、`docs/TERMS.md`）；若开发者中心有对应字段，填入仓库链接。
- [ ] 商店描述已披露一键 npm 安装（含 3 包执行 lifecycle scripts）、在线更新走公共镜像、原生账号登录与全局代理（见 `manifest` desc）。

## 2. 提审审核说明（可直接复制提交）

> 本应用为第三方封装的 `stablyai/orca`（MIT License）远程服务端（`orcad`）及配套零依赖 Web 控制台，运行在非 root 应用用户（`run-as: package`）下。
>
> **入口与鉴权**
> - 默认通过飞牛统一网关入口（Unix Socket `${TRIM_APPDEST}/app.sock`，权限 `660`，前缀 `/app/orca-console`）免密码访问控制台，仅信任网关注入的 `X-Trim-IsAdmin: true` 头，**无默认账号密码**。应用仅申请 `trim.file.sharedAccess` 查询管理员共享授权，`TRIM_API_TOKEN` 仅在控制台后端读取，不传给前端、Orca 或 Agent。
> - 可选的 TCP 直连端口（默认 `6769`）**默认处于关闭状态**；用户在控制台「设置 → 访问与安全」中手动开启前必须设置强密码（PBKDF2-SHA256 摘要，会话令牌仅存 SHA-256，支持单设备/全部设备退出）。
>
> **数据目录与权限声明**
> - 应用运行时数据、设置、会话、配对身份、托管 Agent（`${TRIM_PKGVAR}/managed-agents`）、Agent 包装脚本与在线更新后的 `orcad` 服务端均保存在可写应用数据目录 `${TRIM_PKGVAR}`（默认 `/vol1/@appdata/orca-console`），网关 Socket 位于 `${TRIM_APPDEST}/app.sock`，更新不覆盖随包 server，网络请求体可能临时写入系统临时目录。
> - 应用采用**纯托管模式**管理 CLI Agent：**不**扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，**不**引导执行 `sudo setfacl`，**不**执行任何提权操作。28 种登记 Agent 中 23 种支持一键托管安装（20 种官方 npm 包，需飞牛应用中心安装 Node.js 22/24，其中 `claude`、`opencode`、`amp` 安装时按白名单放行 lifecycle scripts，其余 17 种默认 `--ignore-scripts`；3 种官方校验发行包 `goose`、`antigravity`、`cursor-agent`，强制 HTTPS 与官方 SHA-256 校验、无需 Node.js）；5 种因依赖 Python/uv、缺独立校验清单或无官方 CLI 包暂不支持托管。
> - 卸载时若用户选择「删除所有数据」，`cmd/uninstall_callback` 按清单清理设置、备份（含 `settings.json.pre-managed.bak`）、会话、配对身份、托管目录（`managed-agents`）、Agent 凭据、日志与 `${TRIM_PKGVAR}/server` 更新目录。
>
> **核心测试路径**
> 1. 安装后从飞牛桌面点击 **Orca** 图标打开控制台（管理员账号），确认默认进入 Agents，再到「状态」查看服务和账号。
> 2. 无需登录外部账号即可查看状态、设置、日志及托管 Agent 列表（含 `可安装 23` / `不支持 5` 分组）；未安装 Node.js 22/24 时顶部会提示仅 npm 类暂不可安装（官方发行包类不受影响）。GitHub CLI 设备登录需另装 gh，Orca Cloud、模型服务及客户端配对均可跳过。
> 3. 确认「服务状态」中 Orca 服务端处于运行状态，可在「配对」复制桌面/手机配对链接（日志中已自动脱敏）。
> 4. （可选，有测试端点及凭据时）在「Agents」一键托管安装所需 CLI Agent（需先在飞牛应用中心安装 Node.js 22/24）。在「中转站」点击「新增中转站」配置多个中转站（支持 Anthropic Messages / OpenAI Chat / OpenAI Responses），并通过「应用到全部」同步或在单个 Agent 详情中点击「模型测试」验证连通性。
> 5. 在「设置」确认 TCP 直连默认关闭。在「日志」切换查看 `Orca 服务日志` 与 `控制台日志`。

## 3. 已知特性说明

- **端口说明**：安装向导配置 `port`（默认 `6768`，Orca 服务端）与 `console_port`（默认 `6769`，可选直连端口，默认关闭）；启动脚本与控制台会校验两者不能相同。
- **在线更新说明**：控制台内的「检查更新 / 立即更新」通过 HTTPS 查询 GitHub 官方最新版本，包下载优先自定义及公共镜像，失败回退官方。可在「设置 → 网络与更新源」配置 HTTP/SOCKS 代理与自定义镜像前缀。仅接受官方对应版本和架构的 SHA-256，核对解包 VERSION，校验失败保留旧服务；验证后从临时目录移入 `${TRIM_PKGVAR}/server` 并原子替换（失败自动回滚到旧版或随包内置版本）。
- **网络建议**：Orca 服务端端口与可选 TCP 直连端口仅建议在局域网或 Tailscale 内网中使用，请勿直接暴露公网。

## 4. 商店截图清单（⚠️ 现有截图已过期，提审前必须真机重截）

> **状态（2026-12-30 复核）**：`docs/screenshots/` 现有 8 张截图与当前版本（manifest 1.4.348）不一致，**不可直接上传**：
> `02-status.png` 显示 v1.4.326；`03-agents.png` 缺现版筛选/安装分组；`05-settings.png` 缺 npm 镜像设置且代理标签为旧文案；
> 且图中为示例数据，与「真实运行 + 脱敏」口径不符。尺寸（桌面 1920×1080、手机 750×1624）合规。
> 提审前请在真机 fnOS 上按当前版本重新截取并逐张核对：版本号、筛选/安装分组、npm 镜像设置、
> 配对链接保持默认隐藏、IP/中转站地址/账号邮箱等隐私信息脱敏。重截后更新本节状态再提交。

待重截清单（文件名沿用）：

1. `01-pairing.png` — 配对页：配对链接默认隐藏，可直接复制或点「显示链接」。
2. `02-status.png` — 状态页：服务端状态、Orca Cloud 账号、GitHub CLI 账号与服务端更新（版本号须与提审版本一致）。
3. `03-agents.png` — Agents 工作区（桌面双栏）：Agent 列表（含筛选/安装分组）、图标与详情配置。
4. `04-relays.png` — 中转站页：共享端点、协议探测结果与绑定数量。
5. `05-settings.png` — 设置页：服务端与配对、访问与安全（TCP 默认关闭）、网络与更新源（含 npm 镜像设置）。
6. `06-logs.png` — 日志页：控制台日志 / Orca 服务日志分段切换。
7. `07-mobile-agents.png` — 移动端窄屏：Agent 列表与搜索。
8. `08-mobile-detail.png` — 移动端详情：Agent 详情与返回列表操作。

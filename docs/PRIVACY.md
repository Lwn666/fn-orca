# 隐私政策（Orca 控制台 · 非官方第三方应用）

更新日期：2026-12-30。适用应用：飞牛 fnOS 应用 `orca-console`（显示名「Orca 控制台（非官方）」），开发者 Lwn666。

本应用是开源项目 [stablyai/orca](https://github.com/stablyai/orca)（MIT License）的第三方封装，与 Orca 官方及各 CLI Agent 厂商无隶属或背书关系。

## 数据收集

- 本应用**不向开发者运营的任何服务器收集、上传或出售用户数据**，无埋点、无广告、无第三方统计 SDK。
- 开发者无法远程访问你的 NAS、控制台或其中保存的任何凭据。

## 本机保存的数据

以下数据仅保存在你的 NAS 应用数据目录（`${TRIM_PKGVAR}`，默认 `/vol1/@appdata/orca-console`），文件权限为仅属主可读（0600/0700）：

- 控制台设置（配对/监听地址、代理与镜像配置、全局环境变量）；
- 中转站配置（API 地址、API Key、代理凭据、模型列表）；
- Agent 包装脚本（可能含注入的环境变量）、托管安装的 Agent 程序；
- 原生账号登录态（Claude Code / Codex 等官方登录产生的文件）；
- Orca 配对身份与设备信息、控制台访问密码的 PBKDF2 摘要、会话令牌的 SHA-256 摘要；
- 运行日志（配对链接与常见凭据形态在写入日志前脱敏）。

卸载时选择「删除所有数据」会按清单清理上述目录（含托管安装目录）；选择「保留数据」则保留以便重装恢复。

## 网络请求去向

本应用仅在以下情形发起网络请求，目标均由你配置或为官方源：

1. **Orca 在线更新**：向 GitHub 官方（或你配置的代理/自定义镜像；默认优先公共 GitHub 镜像、失败回退官方）下载更新包与官方 SHA-256 校验和。
2. **Agent 一键安装**：npm 类向 npm 官方源或你配置的 npm 镜像源下载 Agent 官方 npm 包；官方发行包类向 GitHub 官方 Releases API（仅取官方 SHA-256 与版本信息）或官方固定版本 HTTPS 源下载（GitHub 发行包大文件可经你配置的 HTTPS 镜像加速，但校验和仅信官方源）；可经你配置的代理。
3. **原生账号登录**：向 Claude / OpenAI 等官方登录域名发起 OAuth/设备码登录。
4. **中转站请求**：模型列表拉取、协议探测与 Agent 的模型请求会发送到你配置的中转站地址，并携带你填写的 API Key（及可选代理凭据）。
5. **Orca Cloud / GitHub CLI**（可选）：使用其各自官方服务，登录态保存在本机。

请只配置你信任的镜像、代理与中转站：经由它们转发的请求内容（包括 API Key）对该服务运营方可见。

## 权限说明

- 应用以非 root 应用用户 `orca-console` 运行，不执行 sudo/提权。
- 控制台采用纯托管模式管理 CLI Agent：**不**扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，仅申请 `trim.file.sharedAccess` 查询管理员共享授权，`TRIM_API_TOKEN` 仅在控制台后端读取，不传给前端、Orca 或 Agent，也不提供宿主机文件浏览器（`/api/browse`）。
- 应用自身共享目录及由管理员明确授权给应用共享使用的目录，可供 Orca 终端与工作区读写。
- 28 项登记 Agent 中 23 项支持一键托管安装（20 项官方 npm 包需 Node.js 22/24；3 项官方校验发行包 `goose`、`antigravity`、`cursor-agent` 强制 HTTPS + SHA-256、无需 Node.js），5 项因依赖 Python/uv、缺独立校验清单或无官方 CLI 包暂不支持托管。
- TCP 直连入口默认关闭；开启前必须设置访问密码。配对链接等同于密码，请勿外传或暴露到公网。

## 联系方式

问题与反馈：<https://github.com/Lwn666/fn-orca/issues>

# 权限与隔离说明

Orca 控制台与 Orca 服务端均以飞牛应用用户 `orca-console`（`run-as: package`）运行，采用**纯托管模式**管理 CLI Agent。

## 不扫描其他应用私有目录

- 控制台**不会**扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，也不会自动执行其他应用目录内的二进制文件。
- 控制台**不**申请 `trim.file.*` API 授权、不读取 `TRIM_API_TOKEN`、不提供宿主机文件浏览器（`/api/browse`）。
- 控制台**不**引导用户执行 `setfacl` 授权其他应用的私有目录，也不会修改或删除其他应用目录中的文件。
- 仅在飞牛「应用中心 → Orca → 设置 → 可访问文件」中由用户主动授权的共享/个人目录，可供 Orca 终端与工作区读写使用。

## 托管目录与隔离原则

- 托管安装的 CLI Agent 全部位于 `${TRIM_PKGVAR}/managed-agents/<agentId>/`（默认 `/vol1/@appdata/orca-console/managed-agents/`）。
- 包装脚本位于 `${TRIM_PKGVAR}/bin/<agent.cmd>`（权限 `0700`）。
- 登录态与配置隔离存放在 `${TRIM_PKGVAR}/agents/<agentId>/` 或 `${TRIM_PKGVAR}/home/`（与宿主机用户及其他 FPK 应用完全隔离）。
- 原生账号登录（Claude Code / Codex）仅作用于 `${TRIM_PKGVAR}/home/.claude` 与 `${TRIM_PKGVAR}/home/.codex`。

## 从旧版迁移说明

- 升级到纯托管版本后，如原 `settings.json` 中存在指向非托管外部目录的路径或 `homeMode: "reuse"`：
  - 启动时会先将原配置原子备份为 `${TRIM_PKGVAR}/settings.json.pre-managed.bak`（权限 `0600`）；
  - 绝不删除任何外部 `/vol*/@appdata/*` 目录或原有中转站、模型、环境变量配置；
  - 迁移后旧外部路径将停用并标记为「待迁托管」，点击「一键安装」切换到 Orca 托管后，原有中转站与模型配置会自动沿用。

## 暂不支持托管的 Agent

28 项登记 Agent 中，19 项支持官方 npm 包一键托管安装（前置条件：飞牛应用中心安装 Node.js 22/24）；其余 9 项因官方仅提供远程 shell 脚本或依赖宿主 Python 环境，出于安全策略暂不支持托管安装，详见 [AGENT_INSTALLER.md](AGENT_INSTALLER.md)。

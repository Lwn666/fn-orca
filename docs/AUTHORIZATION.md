# 权限与隔离说明

Orca 控制台与 Orca 服务端均以飞牛应用用户 `orca-console`（`run-as: package`）运行，采用**纯托管模式**管理 CLI Agent。

## 不扫描其他应用私有目录

- 控制台**不会**扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，也不会自动执行其他应用目录内的二进制文件。
- 控制台**不**申请 `trim.file.*` API 授权、不读取 `TRIM_API_TOKEN`、不提供宿主机文件浏览器（`/api/browse`）。
- 控制台**不**引导用户执行 `setfacl` 授权其他应用的私有目录，也不会修改或删除其他应用目录中的文件。
- 应用自身共享目录及在飞牛「应用中心 → Orca → 设置 → 可访问文件」中由用户主动授权的共享/个人目录，可供 Orca 终端与工作区读写使用。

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

## 用手机设置 NAS 新工作区目录

1. 在飞牛文件管理中创建专用共享或个人文件夹，可用中文和空格。到「应用中心 → Orca → 设置 → 可访问文件」授予读写权限。授权变化后重启飞牛应用，让控制台重新获取路径。
2. 管理员在手机打开飞牛 Orca 控制台 → 设置 → 新工作区目录，确认 NAS 当前根目录。点「浏览文件夹」，进入目标后点「选择此文件夹」，或输入完整 NAS 绝对路径。点「检测读写」，确认成功后保存。先让正在执行的任务完成，服务重启期间手机会短暂断开。尚未就绪时稍后点「刷新」。
3. 在 Orca 手机端重连此 NAS，在已有提交且没有单独设置 Worktree location 的 Git 项目中新建工作区。用文件管理查看新目录，默认按项目名、新工作区名嵌套。再打开原工作区和历史会话，重启飞牛应用后刷新确认。点「恢复默认」会切回应用 HOME 下的 orca/workspaces。项目级设置优先，普通文件夹原地打开，已有目录不搬迁，请保留旧授权。
4. 负向验收可输入未授权路径，检测应拒绝。浏览仅展示[飞牛环境变量](https://developer.fnnas.com/docs/core-concepts/environment-variables/) TRIM_DATA_ACCESSIBLE_PATHS 和 TRIM_DATA_SHARE_PATHS 提供的授权或应用共享目录及其子目录，每层最多 200 项，不跟随符号链接，不列文件。检测会创建并立即解除链接的临时文件。授权是启动时快照，实际读写仍受系统权限限制。仅选择受信任的目录，设置生效后 Orca 按路径访问，请勿替换为链接。

### 兼容与恢复

只支持 Orca 1.4.327 的 local-default SQLite 主配置。控制台通过本地主机 settings.get 获取实时值。该版拒绝 CLI 写 workspaceDir，因此保存会停服，检查锁、版本、数据库权威标记、文档哈希和旧值，事务更新 settings 中的目录与布局历史及修订信息，重启后再次读取。没有独立的控制台目录副本。不重建 HOME、配对或会话。桌面修改后应先刷新，旧值冲突会拒绝覆盖。

验证失败会尝试按旧值回滚，若主机目录已被其他端更改或无法确认安全停服则停止写入。断电、强制关闭或应用被中断无法保证完成重启及回滚，重新启动后先刷新核对。上线前停服备份整个应用数据目录，若异常保留现场，切勿在运行中替换数据库。

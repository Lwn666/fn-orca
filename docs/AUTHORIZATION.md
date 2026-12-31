# 权限与隔离说明

Orca 控制台与 Orca 服务端均以飞牛应用用户 `orca-console`（`run-as: package`）运行，采用**纯托管模式**管理 CLI Agent。

## 不扫描其他应用私有目录

- 控制台**不会**扫描 `/vol*/@appdata`、`/vol*/@appcenter` 或宿主机全局 `PATH`，也不会自动执行其他应用目录内的二进制文件。
- 控制台仅申请 `trim.file.sharedAccess` 查询管理员共享授权。`TRIM_API_TOKEN` 仅在后端读取，不传给前端、Orca 或 Agent，不提供宿主机文件浏览器（`/api/browse`）。
- 控制台**不**引导用户执行 `setfacl` 授权其他应用的私有目录，也不会修改或删除其他应用目录中的文件。
- 应用自身共享目录及由管理员明确授权给应用共享使用的目录，可供 Orca 终端与工作区读写使用。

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

28 项登记 Agent 中，23 项支持一键托管安装（20 项官方 npm 包，需 Node.js 22/24；3 项官方校验发行包 `goose`、`antigravity`、`cursor-agent`，强制 HTTPS + SHA-256 校验，无需 Node.js）；其余 5 项因依赖 Python/uv 环境、缺少独立静态校验清单或无官方 CLI 包，出于安全策略暂不支持托管安装，详见 [AGENT_INSTALLER.md](AGENT_INSTALLER.md)。

## 用手机设置 NAS 新工作区目录

全局根对同一 NAS 上的 Orca 会话共享。使用[飞牛应用共享授权](https://developer.fnnas.com/api/authorization/shared-access/index.md)，不申请用户个人授权。选择专用目录，不要授权整个个人空间。系统接口要求 fnOS ≥ 1.2.0401、飞牛 App ≥ 1.34.0，安装包另要求 fnOS ≥ 1.2.1200。验收时核对系统和 App 的实际版本，宿主若提供版本信息会在选择区显示。

1. 以管理员身份从飞牛统一网关打开控制台 → 设置 → 新工作区目录 → 飞牛选择文件夹。宿主内直接选择，独立浏览器需允许新窗口。确认授权后返回，若手机未自动更新，点「刷新授权」。取消、拒绝或授权成功均不会直接改动工作区根。TCP 直连不发起飞牛授权。
2. 确认选中的路径，多个目录可点「刷新授权」后进入子目录并点「选择此文件夹」。也可从应用中心 → Orca → 设置 → 可访问文件手动授权后刷新，或手填已授权的绝对路径。点「检测读写」，确认成功后保存。先让正在执行的任务完成，服务重启期间手机会短暂断开。尚未就绪时稍后点「刷新」。
3. 在 Orca 手机端重连此 NAS，在已有提交且没有单独设置 Worktree location 的 Git 项目中新建工作区。用文件管理查看新目录，默认按项目名、新工作区名嵌套。再打开原工作区和历史会话，重启飞牛应用后刷新确认。点「恢复默认」会切回应用 HOME 下的 orca/workspaces。项目级设置优先，普通文件夹原地打开，已有目录不搬迁，请保留旧授权。
4. 使用非隐藏的中文空格目录测试。撤销测试授权后无需重启，检测应拒绝（独立应用共享目录仍可用）。每层最多列 200 个子目录，不列文件，不接受隐藏路径或符号链接。检测使用临时文件，实际读写仍受系统权限限制。仅选择受信任的目录，设置生效后 Orca 按路径访问，请勿替换为链接。

按[飞牛调用方式](https://developer.fnnas.com/api/calling/index.md)，前端通过 @trimjs/web-app 调用 pickSharedFile 或 openAppAuth。独立浏览器使用同源回调和十分钟有效的随机 state，浏览器仅暂存请求标识及授权结果通知。后端浏览、检测、保存前以及停服后写入前查询 trim.file.getSharedAccessibleFolders，与 TRIM_DATA_SHARE_PATHS 声明的应用共享根合并。查询失败时不使用启动环境中的旧授权，只保留应用自身共享根。

### 兼容与恢复

只支持 Orca 1.4.327 的 local-default SQLite 主配置。控制台通过本地主机 settings.get 获取实时值。该版拒绝 CLI 写 workspaceDir，因此保存会停服，检查锁、版本、数据库权威标记、文档哈希和旧值，事务更新 settings 中的目录与布局历史及修订信息，重启后再次读取。没有独立的控制台目录副本。不重建 HOME、配对或会话。桌面修改后应先刷新，旧值冲突会拒绝覆盖。

验证失败会尝试按旧值回滚，若主机目录已被其他端更改或无法确认安全停服则停止写入。断电、强制关闭或应用被中断无法保证完成重启及回滚，重新启动后先刷新核对。上线前停服备份整个应用数据目录，若异常保留现场，切勿在运行中替换数据库。

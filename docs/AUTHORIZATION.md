# 权限与授权说明

Orca 控制台与 Orca 服务端均以飞牛应用用户 `Orca` 运行，只能访问该用户有权限的文件。
自动探测会扫描 `/vol*/@appdata`、`/vol*/@appcenter` 和 `PATH`，找到可执行的 CLI agent 后生成包装脚本接入 Orca。

## 为什么「可访问文件」授权不了 `/vol1/@appdata`

飞牛「应用中心 → Orca → 设置 → 可访问文件」只能选择「我的文件 / 共享目录」，
不能选择 `/vol1/@appdata` 等系统应用数据目录。
其他 FPK 应用的 agent（如 Harness 的 `dsh`、ClaudeCode 的 `claude`）都在各自的
`/vol1/@appdata/<应用名>` 私有目录下，默认只有该应用用户可读。

## 方式一：管理员在 NAS 终端执行只读 ACL 授权（推荐）

1. 以管理员身份 SSH 登录 NAS（或打开飞牛终端）。
2. 对需要接入的 agent 所在目录执行只读 ACL 授权（`rX` = 文件可读、目录可进入，不授予写权限）：

   ```bash
   # 例：DeepSeek Harness 的 dsh
   sudo setfacl -R -m u:Orca:rX /vol1/@appdata/Harness

   # 例：ClaudeCode（仅在需要导入本机登录态时；用中转站不需要）
   sudo setfacl -R -m u:Orca:rX /vol1/@appdata/ClaudeCode/claude
   ```

3. 回到控制台「Agents 与中转站」页点「重新扫描」，控制台会自动识别并生成包装脚本；
   被权限卡住的 agent 行会显示「需授权」，点击「配置」在 Agent 配置抽屉中可查看需要执行的命令。
4. 撤销授权：

   ```bash
   sudo setfacl -R -x u:Orca /vol1/@appdata/Harness
   ```

说明：
- 其他应用目录同理，把路径换成 `/vol1/@appdata/<应用名>`；目录路径可在控制台「系统与日志 → 访问与安全 → 查看数据目录路径」查看，或在 Agent 配置抽屉的「工作目录与登录态」中查看。
- 若应用升级后新写入的文件权限变化，重新执行一次授权命令即可。
- 普通用户没有终端权限时，请 NAS 管理员代为执行。

## 方式二：中转站 / 隔离登录（不需要改系统权限）

- **Claude Code / 其他 Agent**：使用中转站或自定义兼容端点时，不需要授权应用私有目录。
  在「Agents 与中转站」页的「中转站配置（多站 / 多协议）」卡片点击「新增中转站」，在抽屉中填写 API 地址、API Key、认证方式、协议模式与代理（可选），
  点「拉取模型」选择模型（或手动填写模型 ID）后点「保存并同步」（或先「仅保存」，再在卡片上点「默认应用到全部」），控制台会自动应用到已接入的 Agent。
- **其他登录方式**：使用隔离登录目录，在 Orca 终端里运行该 agent 完成登录，或在 Agent 配置抽屉里填写所需环境变量。

## 手动添加未识别的 Agent

「Agents 与中转站」页的 CLI Agents 卡片默认只显示已识别到的 agent。未识别到的可以点击该卡片右上角的「手动添加」，
在「手动添加未识别的 Agent」抽屉里选择类型、填写或浏览可执行文件路径、配置环境变量后保存接入。

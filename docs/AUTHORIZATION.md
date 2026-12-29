# 权限与授权说明

Orca 控制台与 Orca 服务端均以飞牛应用用户 `orca-console` 运行，只能访问该用户有权限的文件。
自动探测会扫描 `/vol*/@appdata`、`/vol*/@appcenter` 和 `PATH`，找到可执行的 CLI agent 后生成包装脚本接入 Orca。

## 控制台文件浏览

仅支持飞牛网关管理员入口。服务端通过 [飞牛后端 API](https://developer.fnnas.com/api/calling/) 查询共享授权与当前 UID 的个人授权目录，再逐项核对用户读取权限。符号链接不参与浏览。TCP 直连没有可信 UID，授权查询失败时也无法浏览。请在应用设置中授权目录后重试。

系统 ACL 只影响应用进程的访问能力，不会自动加入浏览列表。外部 CLI 仍可手填路径或重新扫描。先用 getfacl 记录原权限。父目录缺少通行权限时仅对必要的父目录授予 x，依赖文件按需单独授权。不要授权凭据目录。撤销时仅删除本次新增的条目，原有条目及 ACL mask 应恢复原值，逐项核对父目录和依赖文件。

## 为什么「可访问文件」授权不了 `/vol1/@appdata`

飞牛「应用中心 → Orca → 设置 → 可访问文件」只能选择「我的文件 / 共享目录」，
不能选择 `/vol1/@appdata` 等系统应用数据目录。
其他 FPK 应用的 agent（如 Harness 的 `dsh`、ClaudeCode 的 `claude`）都在各自的
`/vol1/@appdata/<应用名>` 私有目录下，默认只有该应用用户可读。

## 方式一：管理员在 NAS 终端执行只读 ACL 授权（推荐）

1. 以管理员身份 SSH 登录 NAS（或打开飞牛终端）。
2. 以下示例仅处理单个文件。请核对现有权限，将示例路径替换为实际的可执行文件，仅选择对应的只读 ACL 授权命令（`rX` = 文件可读、目录可进入，不授予写权限）：

   ```bash
   # 例：DeepSeek Harness 的 dsh
   sudo setfacl -m u:orca-console:rX /vol1/@appdata/Harness/bin/dsh

   # 例：ClaudeCode（仅在需要访问该私有目录时）
   sudo setfacl -m u:orca-console:rX /vol1/@appdata/ClaudeCode/claude
   ```

3. 回到控制台「Agents」页点「重新扫描」，控制台会自动识别并生成包装脚本；
   被权限卡住的 Agent 会显示「需授权」，点开该 Agent 后，详情提示会给出需要执行的授权命令（也可在 Agents 页的「外部 CLI 权限」查看示例）。
4. 撤销时使用原授权路径，确认不会移除其他用途的 Orca 权限。

   ```bash
   sudo setfacl -x u:orca-console /vol1/@appdata/Harness/bin/dsh
   ```

说明：
- 请勿授权整个卷或整个 `@appdata`。数据目录等路径可在控制台「设置」页底部的「查看数据目录路径」查看。
- 若应用升级后新写入的文件权限变化，重新执行一次授权命令即可。
- 普通用户没有终端权限时，请 NAS 管理员代为执行。

## 方式二：中转站 / 隔离登录

- **Claude Code / 其他 Agent**：中转站用于模型访问。若 Orca 已能运行其他位置的 `claude`，使用隔离目录和中转站且无需导入登录态时，可不访问 ClaudeCode 私有目录。直接运行私有目录内的 CLI、导入或复用登录态仍需对应的文件权限。
  在「中转站」页点「新增中转站」，在抽屉中填写 API 地址、API Key、协议模式与代理（可选），
  点「拉取模型」选择模型（或手动填写模型 ID）并点「仅保存」。如需批量同步，在对应站点点击「应用到全部」。
- **其他登录方式**：使用隔离登录目录，在 Orca 终端里运行该 agent 完成登录，或在卡片里填写所需环境变量。

## 手动添加未识别的 Agent

「Agents」页的 CLI Agents 卡片默认只显示已识别到的 agent。未识别到的可以点击卡片右上角的「手动添加」，
在「手动添加未识别的 Agent」抽屉里选择类型、填写或浏览可执行文件路径、配置环境变量后保存接入。

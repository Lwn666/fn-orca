# NAS Agent 执行单｜原位升级与三项增量复验

仓库 Lwn666/fn-orca，[PR #40](https://github.com/Lwn666/fn-orca/pull/40) 更新本文时未合并。本次改动只做过隔离验证。只在机主授权的维护窗口执行，不合并、不推送临时版本、不打标签，不改上游客户端。**机主已定位到应用 HOME 内的 Grok 原生程序。升级不会自动删除，须核对来源并单独确认清理。**

## 最短执行路径

1. **先记录 Grok 基线。** 在同一台 NAS、同一工作区，用下节步骤对照全新会话的选择器、终端清单、已有会话切换器和控制台。先记录，后刷新。不得卸载独立副本、删除数据库、凭据或历史配置。
2. **按下文“先核实，再动手”执行备份及原位升级。** 现场上次为 FPK **1.4.355**、Orca **1.4.327**。构建前用 `git rev-parse HEAD` 对照 `gh pr view 40 --json headRefOid --jq .headRefOid`，未合并时必须相同，检查该提交的 CI。临时包版本严格高于 1.4.355 和现场实装版本。保留上轮旧包及备份，另做本轮新备份。确认五台设备、会话和 iPhone 重连正常。
3. **Gemini 先看再改。** 升级启动后应仍启用、中转模式且未绑定，free 原生目录保留 18 项。重扫后仍未绑定。单独手动应用 free 的 `dev-amd/DeepSeek-V4.1-Flash`，确认当前项，再点“解除 Gemini 当前绑定”。重新扫描并在获准窗口重启应用，确认未绑定、托管密钥和模型环境已清除、无旧站模型配置残留、原生目录仍在。再手动绑定另一项验证可恢复，最后解除并复查。不要点“应用到全部”。
4. **CodeBuddy 保持现有登录。** 同一系统默认 HOME 下检查 2.192.0 的原生账号面板，预期“已发现凭据，登录未核实”。对照现有 Chinese Site 会话可用状态，勿重登、登出或复制文件内容。没有识别到文件也只应显示未核实。凭据及模型可见均不能证明订阅权益。DSH 保持 Free 中转、官方未登录且无官方 Key，不执行登录。
5. **Grok 复查及重装回归。** 先按下节显式清理并复验，无需先安装。仅经机主授权且保留现场证据后，在控制台单独安装 Grok，确认托管状态、shim 和同工作区新选择器。再仅卸载控制台副本并刷新复查，最终恢复控制台未安装。若原有独立副本、数据风险或未获授权，跳过安装卸载并标未测。其他 Agent 的绑定与站点配置保持原样。禁止生成请求、模型测试和协议探测。
6. 按文末模板回报。故障按下文回滚。只报布尔值、版本与计数，勿提供身份、完整路径、密钥、配对链接、配置文件、认证头或原始日志。

## Grok 六项与七项的核对

**现场证据（机主回传）。** 同主机新旧工作区 installed 均为七项，含 Grok。控制台仅托管六项，Grok 的 managed-agents 目录和 shim 均无，command -v 未找到，API 为 missing。未发现 Orca profile 自管副本或命令覆盖。应用 HOME 下的 `.grok/bin/grok`、`agent`、`gork` 均链接到同目录 `grok-1.0.122`，权限 755，239843208 字节，SHA-256 为 `a13cf78925562bfd98517f272675d735f6881b4983ca40862bc89dee8f9e87f3`，版本 1.0.122 (6601fc1d2a9d)。该路径在 Orca 回退搜索范围内，存在实际可执行程序。仅凭路径无法确定谁安装了它。旧版在已卸载状态没有清理入口。

**显式清理与验收**

1. 升级前只读核对上述链接、目标和摘要，确认新备份可恢复整个 `home/.grok`（含 auth.json、权限和链接）、`agents/grok` 和共享模型库。来源不符或另有用途时暂停并交机主判断。
2. 升级后先打开控制台 Grok 安装详情，预期仍为 missing 且 `agents.grok.installer.grokNativeBin` 为 present。退出 Grok，确认机主同意移除此副本。点“清理 Grok 原生程序”，先取消并核对未变化，再点击并确认。仅清理该 bin 直属 grok 和 grok-版本号可执行文件及 grok、agent、gork 内部启动链接，空目录可移除。若显示 blocked 或报错，停止并核对祖先目录、链接和权限，不要绕过检查。
3. 重新打开详情应为 absent、清理按钮消失。核对上述程序与链接消失、账号配置和登录态保留、agents/grok 和模型库未被清理。不要删除数据库或旁文件。控制台仅刷新自身检测缓存，按下文在 Orca 主动刷新，复查同主机同工作区 installed 和新建选择器，若其余安装未变应均为六项且无 Grok。若无刷新入口，经授权保存工作后在维护窗口受控重启应用并重连复查。若仍有 Grok，按下文排查其他副本与旧会话，单独记录，不强删。

**上游证据。** 以下对应 [stablyai/orca v1.4.327](https://github.com/stablyai/orca/tree/34283ef696c52425cdcc9b72a966585890ca8aef)，现场手机版本和宿主状态仍须对照。

- [手机新建选择器](https://github.com/stablyai/orca/blob/v1.4.327/mobile/src/session/agent-launch/use-mobile-new-tab-agent-options.ts#L189-L202) 合并 `preflight.detectAgents` 和 [聊天可用性](https://github.com/stablyai/orca/blob/v1.4.327/mobile/src/session/agent-launch/mobile-workspace-chat-availability-query.ts#L291-L303) 的可用程序，过滤禁用项。仅可安装不等于已安装。[已有会话切换器](https://github.com/stablyai/orca/blob/v1.4.327/mobile/src/session/native-chat/input/session-options/use-mobile-harness-switch-picker.ts#L258-L276) 还保留当前和选中项。注册表、历史会话和模型列表都不能独自证明新会话可用。
- [终端检测](https://github.com/stablyai/orca/blob/v1.4.327/src/main/preflight/installed-agent-detection.ts#L102-L140) 检查命令、可解析的命令覆盖和 Orca 自管副本。[回退搜索](https://github.com/stablyai/orca/blob/v1.4.327/src/shared/shell/command-resolution/system-cli-install-dirs.ts#L55-L68) 包含 HOME 下的 .grok/bin。[聊天启动器](https://github.com/stablyai/orca/blob/v1.4.327/src/main/agent-acp/acp-launch-registry.ts#L90-L95) 还会查 GROK_HOME/bin。[Orca 自管 Grok](https://github.com/stablyai/orca/blob/v1.4.327/src/main/grok/grok-managed-runtime.ts#L103-L116) 位于有效配置目录的 agent-runtimes/grok，与控制台 npm 安装分开。[自管检测](https://github.com/stablyai/orca/blob/v1.4.327/src/main/runtime/rpc/methods/host-management/managed-copy-detection.ts#L39-L58) 可用启动时读取的发布记录。
- [移动检测查询](https://github.com/stablyai/orca/blob/v1.4.327/mobile/src/session/agent-launch/mobile-agent-launch-queries.ts#L76-L98) 的新鲜期为 10 分钟，打开时的额外刷新按连接和工作区去重，失败可能保留旧结果。[主机聊天快照](https://github.com/stablyai/orca/blob/v1.4.327/src/main/runtime/agent-session/launch/structured-agent-availability.ts#L231-L282) 通过 `agentSession.subscribeAvailability` 推送，相关设置、上游托管发布变化和 [preflight.refreshAgents](https://github.com/stablyai/orca/blob/v1.4.327/src/main/preflight/workspace-agent-detection.ts#L239-L253) 可触发重算。客户端重连本身不保证清除主机快照。

**只读取证与判断。**

- 升级前后各记一次。若同工作区已有授权 Orca CLI，运行 `orca agent installed --json`，只记选中主机、工作区是否一致、总数及是否含 grok。必要时显式传 `--worktree <选择器>`。该命令使用 [preflight.installedAgents](https://github.com/stablyai/orca/blob/v1.4.327/src/main/runtime/rpc/methods/preflight/installed-agents.ts#L158-L194)，也会检查聊天程序，不能当作单纯 PATH 列表。不可用时标未测。核对命令覆盖是否存在及是否可解析，不上报覆盖内容。
- 新版 Grok 安装详情提供默认配置目录的只读线索，API 字段 `agents.grok.grokProfileEvidence`。receipt-and-executable 表示同一发布目录存在安装记录和可执行文件，partial 表示仅部分文件，none 表示未发现，unknown 表示无法核实。不会读取记录内容或执行 Grok。其他配置目录和自定义 HOME 需另行核实。独立副本存在时客户端仍列出可能合理，不能为了凑齐六项删除它。
- 在同主机 Orca 的 Agent 列表主动刷新一次，再观察新建入口；仅重新打开或控制台重扫不能替代这一步。若只有旧会话出现，核对当前或已选项。若刷新前七项、后六项，记录变化及时间。若仍不一致，有授权诊断能力时仅报同工作区 `preflight.detectAgents`、`preflight.refreshAgents` 的 grok 成员布尔值，以及 `agentSession.subscribeAvailability` 中 Grok 的 state 和 chatProgram。无诊断入口则注明，勿截取令牌或整段通信。终端检测为真查替代命令与自管副本；仅聊天为 available 查启动环境及快照；两者均无且新建仍可见时记录客户端版本、连接和界面入口交上游。

## 已通过和待验证

- 机主回报 1.4.355 原位升级、部署一致、五设备配对、会话保留、iPhone 重连、DSH 客户端选择器与 discovery 缓存通过。Gemini free 一页 18 项、多段 ID、失败站保护、切模型和已绑定重启通过。此前 keyruo 与星驰原生接口返回 400 分组不符、free.pirten 返回 403。OpenCode 2.6.7 verbose 只显示 ID，站名仅核对配置。
- CodeBuddy 的已登录依据来自现场 CLI auth_success 与现有会话，控制台只检测凭据线索。本轮 Gemini 未绑定重启、CodeBuddy 新状态、Grok 显式清理、列表刷新与重装卸载回归均待真机验证。所有真实生成调用未测。下方全量清单供需要扩展验证时使用。

隔离验证使用 Gemini CLI 0.74.1、假密钥及本地 HTTP 模拟站。ACP 保留多段 ID，两个示例的请求均为 `/v1beta/models/<命名空间>/<模型>:streamGenerateContent`，路径分隔符未转义，认证头存在，URL 不含密钥。模拟站返回错误，不代表真实站点能生成。控制台测试端点在本地模拟测试中使用相同分段和 `:generateContent`。

## 先核实，再动手

1. 用 `gh pr view 40 --json state,headRefOid,mergeCommit`、`gh pr checks 40` 核对最终 SHA 和 CI。未合并时只在获准验收 PR 的前提下使用该 head。已合并则核对合并提交及相对上述代码的差异。若新增代码未经验证、CI 未通过或来源不符，停止。用干净独立目录检出核定提交并记录完整 SHA。
2. 在 NAS 查 `appcenter-cli list` 和应用中心详情，确认包名是 `orca-console`，记录**实际安装的 FPK 版本**、Orca 服务端版本、架构、Node、卷、应用数据真实路径及剩余空间。旧包名不同、查不到版本或不能原位升级就停止。不要假定版本未变化。记录端口、运行状态、配对设备数、历史会话数、登录方式、代理是否启用、站点名称及模型数、五个 CLI 版本和绑定。确认旧客户端能连接。
3. 在独立构建副本里仅改 manifest 的 version，按 X.Y.Z 数字比较，临时版本必须严格高于 NAS 实装版本和当前源码版本，例如取两者较大者再将补丁号加一。预先准备可恢复的原包、原服务端和配置。用 `scripts/fetch-orca-server.sh <已核实的服务端版本>` 固定服务端，避免同时改变上游。确认架构与 NAS 一致，用 `scripts/build.sh` 打包，仅在设备允许且获准时用 `scripts/build.sh --nosign`。对 orca-console.fpk 计算 SHA-256，上传后复核，确认安装界面版本正确。
4. 通知用户保存工作。停止应用，确认控制台、服务端和托管 CLI 全部退出。**本次停机后新建回滚点**，不能沿用旧备份。优先对应用登记信息、程序及完整应用数据做一致性快照，同时将真实应用数据目录完整备份至独立受限位置，包含隐藏文件、settings、home、agents、managed-agents、bin、orca-profile、数据库及旁文件、密钥、登录态、配对和会话。保留属主、权限、ACL、扩展属性和符号链接，禁止把备份放进源目录。限制访问，备份加密保存。生成校验和并复核，试恢复到隔离目录，比对文件数、关键文件哈希与权限。核实回滚手段能恢复旧版本及登记状态，缺任一条件即停止并恢复原运行状态。
5. 通过应用中心手动安装，确认页面明确为**同包原位升级**且保留数据。禁止卸载、重装、清数据、运行 scripts/reinstall.sh 或重置配对。若要求先卸载，取消。升级后检查实际版本、服务端状态、端口、控制台、已有客户端免重新配对连接、历史会话、代理与站点配置、登录态和托管路径。先记录差异，再进行模型测试。不要导出环境变量、凭据文件、配对链接、账号标识或原始日志。

## 验收方法

先保留原绑定并记录升级后未经重应用的状态。逐个 Agent 打开中转站配置，核对协议、拉取列表并按需保存同步，避免“应用到全部”。按站比对拉取的有效 ID 集合、手填覆盖和实际可选项，不能只看数量。以截图值作定位线索，以真机现状为准。控制台跨站选项用于重新绑定，当前会话的可选项取决于 CLI。每次应用后新建会话，检查模型刷新，切同站第二个模型，再切到已授权兼容站的同名模型，切回原站并重启复查。没有第二站时标记未测，不借用其他站密钥。本轮仅检查目录和配置，不发生成请求，不记录认证头或密钥。旧进程可能保留启动时的环境。

| Agent | 真机核对项 | 已知边界及本地证据 |
| --- | --- | --- |
| Claude Code | free.pirten / gpt-6.3-astra。检查当前站完整目录、站名前缀、切换后旧站消失，直连 Messages，不新增本地代理。 | 2.1.358 在中转模式关闭实时发现，通过隔离 .claude.json 的 additionalModelOptionsCache 读取已同步目录。Default 和系列别名仍可见。网关变更后从控制台拉取并保存同步，再新建会话。 |
| DeepSeek Harness | Free / dev-amd/DeepSeek-V4.1-Flash。逐站检查兼容 provider，显示名只加一次站名，保留 dev-amd/ 路径，同名模型的凭据引用分开。 | 0.3.0-rc.5 的 acp、headless 用 --dump-config 验证两站同名模型。该安装未提供 tui profile。内置插件、账号权益和实际调用须真机确认。 |
| Codex | keyruo / gpt-6.3-astra。检查当前站所有 Responses 模型，跨站从控制台重绑。切换后两处 config.toml、模型目录与新会话一致。 | 0.180.0 的 model/list 核对本站可用档位和默认值，未知模型档位列表应为空。仅支持 Responses。 |
| OpenCode | 星驰 / gpt-6.1-sol。核对全部兼容站，名称无双前缀，provider/model 不截断，通用 OpenAI 或 Anthropic 环境变量不携带站点密钥。 | 1.19.6 的 models --verbose 实测保留 team/foo 及站名。其他版本的纯文本列表可能只给 ID。保留用户自己的 provider、白名单和认证配置，可能影响可见范围。 |
| Gemini CLI | 托管 CLI 选 Gemini 原生协议，确认多页 /v1beta/models 中支持 generateContent 的模型，排除仅嵌入模型。切换后检查当前站 ACP 列表与默认项、无重复 /v1beta、URL 不含密钥。 | 0.74.1 隔离 ACP 实测只列两个配置模型。假密钥请求到本地 mock 的 /v1beta/models/fake-model:streamGenerateContent，x-goog-api-key 在请求头。动态模型配置和内置项随版本变化，部分预览模型受上游条件限制。单站最多保存 2000 项。 |

本地检查使用 Node 22，具体结果以构建提交对应 CI 为准。上述 CLI 试验使用隔离目录与测试配置，未验证付费调用、真实账户权益或 NAS 客户端渲染。

## 官方账号与恢复

- 中转站可用不代表官方订阅有效。用现有未登录环境或独立干净测试 HOME 核验，禁止注销已有账号。Claude 和 Codex 用 CLI 登录状态交叉验证，API Key 不作为官方订阅证明。Codex 无账号且无外部配置时不应列出内置订阅目录。DSH、OpenCode、Gemini 仅有文件不能证明登录，控制台应标为未核实。
- 核对中转目录没有混入未经确认的官方订阅项。保留独立 API、免费、本地和用户配置的来源。若原生 CLI 仍展示不可用内置项，记录版本、位置、可否实际选择和脱敏证据，标为上游限制或失败，不判为已登录。已有官方登录时检查原账号仍可用，不推断订阅等级。
- 还原五个 Agent 的原站、模型、协议覆盖和认证模式。切回原生时检查中转变量及托管目录已撤销、用户原配置仍在。复查其他 Agent 未变化，旧客户端和会话可用。

## 失败与回滚

发现串站、凭据暴露、数据丢失、配对失效或服务异常立即停止请求并停应用，保留受限的故障快照，仅上报脱敏摘要。疑似泄露通知机主按站撤销或轮换。使用已验证的本次快照恢复原程序、登记状态和同一时间点的数据，恢复权限后校验并启动。若平台阻止降级且无完整快照，保持停机，报告机主决定，禁止卸载绕过。恢复后复验原版本、端口、配对、会话、配置、登录和模型绑定。验收完成后按机主保留策略处理备份。

## 结果回报模板

```text
时间 / 执行人 / 授权窗口
PR 状态 / 实际构建 SHA / CI 链接
NAS 架构 / 原版本 → 临时版本 / 服务端版本 / FPK SHA-256
本次备份时间 / 校验与试恢复 / 原位升级结果
服务与端口 / 旧设备免配对 / 历史会话 / 配置及登录保留
本轮必填 Gemini 解除后重扫及重启、CodeBuddy 凭据提示与登录保留、Grok 升级前后与重装卸载对照
Grok 两种选择器 / installed / detect / refresh / chatProgram / 独立安装线索 / 覆盖是否可解析 / 原生程序摘要匹配 / 清理前后状态 / 账号配置保留
全量时逐项填写 Claude、DSH、Codex、OpenCode、Gemini
  CLI 版本 / 站名 / 预期与实列数量 / 缺失或多余 ID / 站名前缀
  同站切模型 / 跨站与返回 / 请求归属 / 重启缓存 / 订阅区分
  通过、失败或未测 / 原因 / 脱敏证据
原绑定恢复 / 其他 Agent / 是否回滚与复验 / 遗留问题
```

### Codex 思考档位与隔离复测

拉取模型时读取 `supported_reasoning_levels`（字符串或含 `effort` 的对象）或 `supported_reasoning_efforts`，仅接受列表内的 `default_reasoning_level` 或 `default_reasoning_effort`。只有布尔值或没有声明时不推断。CLI 0.180.0 在没有默认值时可能显示 `none`，未手选时 mock 请求不含 effort。

已向站方确认能力时，在编辑中转站的「Codex 思考档位」按完整原始 ID 填写，例如 `{"group/model":{"levels":["low","high"],"default":"high"}}`。覆盖项优先于声明，同站重新拉取后仍保留。清空并保存同步可恢复自动读取。更换地址、密钥、认证或代理后需重新确认。可在安装两款 CLI 的开发机执行 `ORCA_TEST_RELAY_CLI=1 node --test tests/relay-cli.test.mjs`，仅向本地 mock 发送假凭据，捕获请求后返回 400。

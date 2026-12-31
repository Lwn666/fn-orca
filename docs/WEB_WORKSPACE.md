# 网页工作区实验版

**仅用于隔离的机主单人测试实例，默认构建和默认入口均关闭。** 已验证本地 HTTPS 模拟网关，飞牛真实网关、手机 WebView、账号登录和模型对话未验证。推荐在隔离副本验证已有局域网监听与网页共存，不要改生产 NAS 的监听地址。

## 操作体验

机主在本人专用浏览器登录飞牛，在「配对」点「打开工作区」。控制台按需申请一次新的设备配对链接，并在新标签打开官方客户端。新邀请会替换尚未使用的电脑邀请，已完成的配对保留。再次打开时若官方询问是否更新已存端点，仅在核对为本应用的 HTTPS 同主机、同端口、WSS 工作区前缀后点「Connect」。若飞牛 App 拦截窗口，在系统浏览器中打开同一控制台重试，不复制任何配对凭据。工作区的「Add project → Browse folder → Select folder → Open as Folder」选择已授权目录，点「＋」选择已安装的 Agent。安装和账号登录仍走控制台「Agents」，本人完成厂商授权。打开工作区不会自动绑定 GitHub。

离开前点「断开网页会话」并关闭所有工作区标签。它关闭代理连接并作废本次网页 Cookie 和路径，不撤销上游设备身份。旧路径即便带上新 Cookie 也不能重新握手。浏览器按来源持久化配对，路径变化不能隔离本机存储。不要使用共享浏览器。飞牛退出能否同时结束长连接需现场验证，未验证前不要投入生产。

## 构建

在全新副本，使用 Linux x86_64、Bash、curl、sha256sum、dpkg-deb、Python 3 和已有 fnpack 签名环境。预留额外约 1.5 GiB 临时空间。每次重建先重新拉取纯服务器，避免混入上次的资源。

```bash
bash scripts/fetch-orca-server.sh 1.4.327
WITH_ORCA_WEB=1 bash scripts/build.sh
```

正式签名条件及版本管理与普通包相同。默认发布工作流不变。只验证资源可在独立副本拉取服务端后单独运行 `bash scripts/fetch-workspace.sh`，无需 fnpack。脚本固定[官方 1.4.327](https://github.com/stablyai/orca/releases/tag/v1.4.327) amd64 deb 和 GitHub 发布资产 SHA-256，核对服务端版本、架构及 CLI 摘要，按官方隐藏清单提取 2649 个普通文件，拒绝越界、链接、重复及摘要不符。未安装 deb，未改客户端。许可见包内 THIRD_PARTY_LICENSES.md。网页资源磁盘占用约 115 MiB，另有约 5.4 MiB 许可文件，合计单独 tar.gz 实测约 33.6 MiB，实际 FPK 增量未测。

纯服务端与 deb 生成的 orcad 标识不同。1.4.327 x64 实测核心 JS 和 CLI 相同，deb 另含可选 agent-browser；[官方产物摘要算法](https://github.com/stablyai/orca/blob/v1.4.327/config/scripts/orcad-distribution/server-bundle/orcad-artifact-version.mjs)计入该文件。不要推定其他版本兼容。补网页不提供桌面浏览器辅助程序、听写等全部功能。

## 共存原理与安全边界

[官方 CLI 搜索路径](https://github.com/stablyai/orca/blob/v1.4.327/src/shared/web-client/bundled-web-client-root.ts)中的 renderer 会随原生服务端口提供。构建改放在独立的 `app/server/fn-web/renderer`，构建与入口校验均拒绝旧布局。纯服务端 [pair 的返回规则](https://github.com/stablyai/orca/blob/v1.4.327/src/main/runtime/rpc/server/pairing/direct-pairing-offers.ts#L105-L126)在不提供网页时返回空 webClientUrl，但仍可独立指定每次邀请的 WSS 地址。控制台按[原版 URL 规则](https://github.com/stablyai/orca/blob/v1.4.327/src/main/runtime/rpc/server/runtime-rpc-pairing-types.ts#L171-L185)原样编码官方 pairingUrl 放入片段。不会改写配对内容。仅网关提供受认证静态文件和 WS 转发。官方监听地址不变。共存开关本身不修改、增开任何监听。

上游未使用的邀请可能在换地址时复用同一设备 ID，因此点击网页和刷新电脑链接都会轮换未使用的邀请。应先完成一种配对，再发起另一种。已配对设备有自己的权限，网关注销和网页断开不等于上游撤权。网页端会使用 [localStorage](https://github.com/stablyai/orca/blob/v1.4.327/src/renderer/src/web/pairing/web-runtime-environment.ts) 和 [IndexedDB](https://github.com/stablyai/orca/blob/v1.4.327/src/renderer/src/web/runtime/security/web-device-key-store.ts)，服务端可[派生不同设备记录](https://github.com/stablyai/orca/blob/v1.4.327/src/main/runtime/rpc/server/pairing/device-key-fork.ts)，不能凭最初邀请 ID 自动撤销或误伤其他设备。换机时须由机主核对原生设备列表并移除对应浏览器，再清除该专用来源的站点数据。不能将机主浏览器交给其他用户。若需要多人共享同一浏览器、统一网关撤销所有原生设备权限，保持关闭。控制台其他管理 API 仍按原有管理员权限工作。

## 飞牛隔离验收执行单（交给 NAS Agent）

1. 仅在隔离测试设备，先确认有**独立、只供本应用使用的 HTTPS 来源**及可信 TLS。浏览器按来源共享 Cookie 和存储，路径不隔离其他应用。若飞牛只能与其他应用共用来源，不启用。禁用 TCP 直连，避免额外控制面。验证应用的 0660 Unix socket 仅可由预期网关和应用访问。
2. 在无生产数据的网关探针上查明 HTTP 和 WebSocket Upgrade 是否均保留完整前缀、外部 Host（允许 Unix 网关仅保留主机名）、Origin、Cookie，是否剥除请求者自带的所有 X-Trim-* 并按登录态重新注入 X-Trim-IsAdmin、X-Trim-Userid（正整数）、X-Trim-Username。测试匿名、非机主、伪造头、已退出用户、机主及主动注销长连接。只记录是否符合，勿记录请求头原文。若无法证实，保持关闭。不得将普通 TCP 反代直接接入这个 Unix socket。
3. 仅复现已有 0.0.0.0 监听的测试实例，使用仅限可信测试网段的访问控制，确认原生端口不对公网开放。先用官方客户端连接临时项目，记录已连接基线。不要为使用网页而放宽原监听。在启动控制台进程的**服务管理器环境**中注入下列变量后重启测试应用。替换为已核实的真实值，来源后无斜杠。控制台的 Agent 环境变量不生效。若平台不能独立安全注入，不修改签名包，保持关闭。

```text
FN_ORCA_WORKSPACE_ORIGIN=https://orca.example.test
FN_ORCA_WORKSPACE_UID=42
FN_ORCA_WORKSPACE_LAN=1
```

4. 先检查原生端口 /web-index.html 以及 /fn-web/renderer/web-index.html 不能取到页面。原生端口仍只负责原有协议，外部伪造身份不得取得工作区。从指定来源打开 /app/orca-console/。检查只有指定机主看到按钮。匿名、其他管理员、错误来源、无会话的静态请求和 Upgrade 都不得取得页面或 101。使用合法管理员的浏览器按按钮后，检查 HTTP 与 WSS 均在该来源的 /app/orca-console/work/ws 下。只记录来源、路径和状态码，不保存完整 URL、HAR、剪贴板或截图。若页面 403，先检查网关身份、Cookie、Host 和前缀；页面可见但一直连接中，核查 Upgrade 与 Origin。不可通过关闭校验来兼容网关。
5. 保持原生客户端在线。用新临时项目读无敏感内容的文件，断网再恢复，刷新页面确认终端恢复。点断开后网页连接应关闭，旧 Cookie 和旧路径重连应失败。重新打开网页完成端点确认，全程核对已配对原生客户端仍能读测试项目。测试服务重启、未授权再连接、手机新窗口、飞牛退出与设备换人。若长连接在网关注销后仍可使用，保持关闭。应用本身每次握手校验身份，最长一小时主动断开，无法独立获知中途的网关注销。
6. 回退时移除三个变量、重启测试控制台，不改原监听与配对设置。仅回环实例沿用 127.0.0.1，不设置 LAN 开关。其他绑定地址暂不支持。回报版本、原生端口拒绝网页、配对前后原生连通性、网页终端、断开重连、注销、用户切换与移动端结果，未测单列。

## 运行时及更新

只有经过校验的随包服务器才启用入口。同版可写服务器在网页功能配置有效且资源存在时让位给同版随包服务器，保留原可写目录。更高版本可写服务器仍优先，网页按钮提示不兼容。在线更新继续下载原版纯服务器，不把旧网页复制到新版；服务停止或退出会断开所有代理会话。失败回滚后按恢复的版本重新选择，需重新打开页面。后续支持新版本需单独审查官方 deb 摘要、清单、CLI、配对及代理行为。

## 本地验证边界

用临时受信 CA、独立 Chromium 配置、空 HOME/profile、回环监听与模拟 HTTPS 网关转发到真实控制台 Unix socket。点击新按钮获得临时邀请，浏览器打开目录，终端输出 PRODUCT_OK；断开模拟网关所有 WebSocket，恢复后终端输出 RECONNECTED，刷新后仍在。握手需允许精确路径及同路径加 `?orca-client=web`。自动化测试还覆盖来源、用户、会话、路径、静态文件完整性、代理头、重连、过期、服务重置与日志脱敏。没有真实飞牛验收或生产授权。


第二轮在独立网络命名空间用 0.0.0.0 监听、模拟私网地址 192.168.77.9。纯服务端原生端口 /web-index.html 返回 404。独立 HOME 的官方 CLI 以配对身份访问 status，确认 target.kind 为 environment。Chromium 经模拟 HTTPS 网关同时显示 Connected，再次打开确认 Connect 后仍在线；原生客户端用先前已配对身份复查成功。初测模拟用户切换时，新请求返回 403，旧 WS 未立即断开。已补充同一 Cookie 身份变化处理。复测时机主页面返回 200，换成另一管理员返回 403，恢复原身份后会话仍为失效。若注销根本没有被转发、Cookie 已清除或没有后续请求，控制台无法察觉，网关仍须主动关闭长连接。手动断开后重连返回 403，浏览器存储仍在。以上不代表真实飞牛会联动注销。

飞牛 nginx 使用 `$host` 时可能去掉端口。仅 Unix 网关允许 Host 等于配置中的完整主机和端口或其中的主机名。配对地址始终使用配置的 HTTPS 来源对应的 WSS 地址，启动、断开和 Upgrade 必须携带完全匹配的 Origin，不读取转发头推断端口。普通页面 GET 可能没有 Origin，此时无法从剥去端口的 Host 还原外部端口，仍须在网关限制入口，不能将端口差异作为 Cookie 隔离。探针结果不能证明专用来源或工作区已通过验收。

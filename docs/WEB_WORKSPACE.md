# 个人网页工作区

**仅适用于机主本人、专用浏览器和可信 NAS 应用。** 同源脚本可访问官方客户端的配对存储或借用机主登录态。请勿在共享浏览器、存在不可信同源应用或需要多用户隔离的环境启用。其他飞牛管理员仍有原控制台管理权限，首次启用者即绑定管理员。

## 使用

1. 用常用的可信 HTTPS 地址登录飞牛，在控制台「配对」点「启用个人网页工作区」，核对确认框中的地址。只需设置一次。重启会结束当前会话，保留开关。
2. 选应用默认或已授权目录，点「检测读写」。不会自动保存根目录，默认目录不存在时可创建。点「打开工作区」，核对同一服务器后按提示 Connect。在 Add project → Browse folder 手动选择刚才的目录。新配对会替换未用电脑邀请，可能新增设备记录。已配对客户端继续使用。
3. 点「返回工作区」优先聚焦仍显示本次工作区的原标签。若控制台刷新、标签关闭，或原标签已从失败页返回控制台或转到其他页面，则保留原页面，在新标签里用同一浏览器的现有会话恢复，不再申请邀请。恢复依赖官方客户端存储。手机拦截新窗口时手动切回原标签，只有确实无法连接时才确认「重新配对」。
4. 网页会话最长 8 小时。首次未连接、所有工作区连接关闭或掉线后留 30 分钟重连。经验证的 WSS 连接恢复时结束倒计时，全部断开后重新计时。打开的后台连接也算在线。轮询、读取资源与点击返回均不能延长 8 小时上限。到期需通过飞牛身份检查重新打开。
5. 退出飞牛前点「断开网页会话」，长期不用点「停用个人网页工作区」。前者保留开关，后者立即断开并持久关闭，保留绑定。两者都不撤销原生设备、不清理官方客户端存储。飞牛注销不保证已建立的连接同步断开。弃用浏览器时核对并移除对应设备，清理专属浏览器数据。

## 从 1.4.363 一次预览迁移

用原签名用户从干净代码构建更高版本同名 FPK，按现场规则递增 manifest，保留旧包与数据。无需修改 cmd/main，不创建标记，不改原监听，不把临时环境变量写入新包。旧标记和 FN_ORCA_WORKSPACE_* 不被读取。核对平台签名，遇警告停止展示。获准后保存工作、保留数据原位升级，重启会中断现有会话。首次进入仍默认关闭。

Linux x64 使用 Bash、curl、sha256sum、dpkg-deb、Python 3 和 fnpack，另预留约 1.5 GiB 临时空间。先拉取固定纯服务端，再构建：

```bash
bash scripts/fetch-orca-server.sh 1.4.327
NOSIGN=0 STRICT_VERSION_MATCH=0 WITH_ORCA_WEB=1 bash scripts/build.sh
```

构建脚本仅对匹配的 x64 1.4.327 自动包含资源；WITH_ORCA_WEB=0 可选纯服务端。未指定服务端版本的流程仍可能拉取其他版本。脚本校验[官方发行包](https://github.com/stablyai/orca/releases/tag/v1.4.327)的 CLI 与 deb 摘要及 2650 项清单，保留许可，不安装 deb。原始资源保持在 server/fn-web/renderer，避免原生端口直接提供网页。官方 2650 项不改写，另生成下述交付用模块包。

### 首屏与恢复

带网页的构建需要 Node.js 22.20+（构建用，非 Orca 运行时）。`scripts/build.sh` 自动执行 `node --experimental-vm-modules scripts/pack-workspace.mjs`；复用已核实的 1.4.327 随包资源时，在空的私有构建目录复制程序文件，不要复制 profile、会话或应用数据。旧版 813 项的 `startup.json` 不能混用：仅在构建副本中移出旧文件后重新生成，保留原包，勿修改安装目录。Node 仅解析、不执行官方代码。固定入口的静态依赖中，839 个小模块只重定位编译器生成的前置静态 import；每个模块重新解析核对依赖，含动态 import 或 import.meta 等仍走原路径。`server/fn-web/startup.json` 有独立固定摘要；构建、服务加载和每次传输时校验，浏览器 fetch 另校验完整性。内容不符时拒绝，不更新摘要来迁就错误版本。

只对摘要匹配的入口 HTML 调整交付顺序。浏览器在加载官方入口前建立文档级 import map；同一模块的包内外引用指向同一个 Blob URL，卸载时随文档释放。不注册 Service Worker，不持久缓存、不设置浏览器并发。缺少可选模块包或浏览器不支持 import map 时仍按原 URL 加载模块。代价是未配对时也会取 3,140,510 字节（压缩前）的模块包。新增 26 项来自重复配对刷新都请求的脚本，未将一次性新手提示的完整依赖并入。入口文档本身被网关拒绝时无法显示应用内提示。样式、模块包、入口依赖失败或启动超过 25 秒时可手动「重新加载」当前页面或返回控制台；不自动刷新、不新建邀请、不把重试记为原轮次成功。

出现第一个可交互控件后继续监听上游 `vite:preloadError`。如果之后加载某个页面或功能失败，会显示可关闭的「部分功能未能加载」，不抢焦点、不记录异常详情、不拦截上游异常。请先保存进行中的工作，选择「重新加载」并确认。这个事件不能覆盖所有网络错误，也不能据此判定网关错误码。

资源缺失或损坏时安装匹配的完整包。启用后同版优先随包运行时；若已有同版可写实例正在运行，按界面提示保存工作后重启一次 Orca 服务端。更高版本可写运行时仍优先，在线更新会停止网页会话，需配套新版控制台才能恢复网页，不自动降级。原生入口保留。

## 安全与验证

仅信任权限受限的飞牛网关 Unix socket。首次设置从管理员请求读取 UID，要求有效用户名、HTTPS Origin、同源浏览器请求、用户确认的来源与 Host 匹配。允许网关去掉 Host 端口，不采用转发头。WebSocket 和写操作仍要求完整来源；静态 GET 可能没有 Origin。仅该机主管理员可使用。空监听配置仅在确认已有同应用用户的 IPv4 通配监听时启用，不向服务端追加绑定参数；明确绑定支持 127.0.0.1 和 0.0.0.0。无法确认时保持原监听，不开放网页。

应用数据目录 workspace-owner.json 以 0600 原子写入，仅保存管理员 UID、HTTPS 来源和开关。损坏或权限异常时拒绝重新认领。地址或机主确需更换时，由有权维护应用的管理员停整个应用，私下备存并移走该文件，重启后由机主重新绑定。不要删除 profile 或其他设置。

历史安装版 1.4.366 已在真实网关验证首开、返回不新增邀请、断开；60 次刷新严格通过 58 次，另有一次脚本网络失败、一次非入口脚本 403。两者均未造成白屏，不把上游异常与 403 强行归为同一原因。新改动目前只通过模拟环境，未安装。下一次获准现场验证需覆盖：首次绑定、整应用重启后仍启用、关闭标签再返回不增邀请、旧页拒绝与原客户端可用。停用、重启前另确认范围。

## 网关突发与排查

私有 Unix socket 最多 256 条连接。按一个浏览器约 100 多条并行流加刷新重叠估算，工作区同时接纳 192 个资源请求，其中最多 16 个从读取到响应关闭，其余按到达顺序等待。超过接纳量返回不可缓存的 503 并关闭该连接。控制接口和 WSS 不排这个队。64 条差额是预算，接收连接时还不知道路径，空闲连接、慢请求或多标签仍可能耗尽总额度。部署前核对进程文件描述符余量、内存及网关上游限制，WSS 还会占用到本地服务端的连接。TCP 直连限制不变。

保留工作区资源的 private, no-store。即使文件名有指纹，浏览器直接命中也可能在撤权后继续使用旧路径的内容，且无法改善冷启动。出队后仍走原有会话、身份、来源、清单及摘要检查，读完再验。撤权不能收回已发送的字节。

异常后约 10 秒输出一次 gateway cumulative counters，仅含自启动以来累计数字。peak 和 drop 覆盖整个私有监听器，drop 发生在进入请求处理前。其余只计工作区路径，entered 包含排队及过载，busy 是主动拒绝，finished 是交给本机网络栈的响应，其中 failed5xx 包含过载，earlyClose 是未完成即关闭。不能把 finish 当成浏览器收到，也不能从未见 drop 推断网关健康。按同一时间窗对照网关状态、上游状态、连接耗时和错误类别，区分未选上游、连接失败、处理中断及已返回错误。严禁导出原始日志行、HAR、地址、路由、身份、Cookie、邀请、帧内容。

工作区 HTTP 响应带固定标识 `X-Orca-Workspace: console`（包括应用主动拒绝）。只在受信机主的 `webWorkspace` 状态内提供 `startupPacked` 和 `gateway` 数字快照。取同一进程的前后差值，核对 forbidden、other4xx、failed5xx、earlyClose 等，peakActive/peakQueued 是累计峰值，不做差。先确认成功资源能收到标识；标识缺失不单独证明错误由网关返回，应与应用计数、网关访问及鉴权错误时窗交叉比对。没有累计日志应写明「未观察到异常上报」。

`scripts/workspace-network.mjs` 按每页 CDP 请求 ID 统计网络请求。观测前启用 `Network` 和 `Runtime`，按轮统计 `Runtime.exceptionThrown` 次数 (`exceptions`)，不保留错误正文或堆栈。即使页面能操作，正常加载或模拟网关候选测试出现未捕获异常也判为失败。异常次数和网络失败分别统计，两者同时出现不能证明因果关系。HTTP 失败和取消可同时出现，failed 去重。refetched 是同页同文件在失败后再次请求，recovered 是其中随后成功的次数，不推断触发方，也不抵消失败。模块包、JS、文档、取消、重置和其他网络失败分别计数。HTTP 200 加完整性校验失败可能没有 CDP 网络报错，必须另查启动面板的 data-failure 及实际 #root 操作能力，不能把错误提示当成加载成功。对照内存时，同时记录进程运行时长、RSS、heapUsed、external、arrayBuffers（字节，存在重叠，不能相加）、FD 及队列空闲值，在负载前、结束后及空闲 10/30/60 分钟复核，不为采样重启或强制 GC。

### 导航和断开后的回收（O2.1）

`tests/workspace-idle.mjs` 在 Linux 单个 Node 22 进程里加载实际 `createWorkspace`、`monitorGateway`，使用私有临时目录、仅回环的假上游和 Unix Socket；不加载安装目录、真实凭据或浏览器。显式选择 `--quick`（100/500/1000 ms）或 `--hour`（1 秒及 10/30/60 分钟）。示例：

```bash
# 从仓库根目录执行，out 为本轮新建的私有目录。无需 npm install。
umask 077
out=$(mktemp -d ../runs/orca-idle-XXXXXX)
node tests/workspace-idle.mjs --quick > "$out/quick.jsonl" 2> "$out/quick.err"
# 仅在需要长观察时另起限时后台命令执行下行，不并行启动多份。
timeout -k 5s 3700s node tests/workspace-idle.mjs --hour > "$out/hour.jsonl" 2> "$out/hour.err"
```

- 启动一次模拟会话，四轮串行读取页面、握手、字节回显和成对读取 256 KiB 测试资源；前三轮关闭再恢复，第四轮显式撤销。每次最多两项资源传输。验证旧页 403 和无法恢复后关闭回环上游，只留下与负载前相同的专用 UDS 监听器。负载限时 45 秒，空闲采样按单调时钟等待，不轮询、不强制 GC。
- 每行只输出阶段及计数。`peers` 为回环侧已升级的连接，`sockets` 为网关已接入连接，不含监听端。`gatewayListeners`、`backendListeners` 是两个 Server 的事件监听器数，`staleFinish` 是已关闭响应上多出的完成监听器数；`fd` 去掉枚举目录时的临时 FD，分类只给数量。断开瞬间可能仍有正关闭的描述符，该行照实保留，空闲检查点再要求 FD 不高于基线，socket FD 回到基线。
- 已用堆、RSS、外部缓冲区看趋势，不相加，单项增长不是判漏条件。严格通过还要求每次检查点队列、传输、连接均清零，终行 `stage=complete`、`passed=true`、样本数正确且进程退出码 0。提前停止时只报已完成检查点，不补齐缺失数据。这里是回环升级后的字节回显，不是实际 Orca RPC、TLS 或真实浏览器负载。
- `tests/workspace-navigation.browser.mjs` 单独在临时 Chromium 环境运行实际控制台和启动页，所有浏览器请求由离线夹具响应。检查入口脚本失败、返回控制台后恢复、保留未保存内容、关闭提示、确认刷新、关闭再返回和显式断开；它不替代下节的完整上游资源验证。

### 隔离浏览器复验（Linux x64）

在临时私有目录用仓库脚本下载固定版本。需要 Node 22、/usr/bin/chromium、openssl 和 dpkg-deb。临时自签证书仅供隔离测试上下文使用。

```bash
set -eu
repo=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -r scripts "$work/"
cd "$work"
mkdir app
bash scripts/fetch-orca-server.sh 1.4.327
bash scripts/fetch-workspace.sh
node --experimental-vm-modules "$repo/scripts/pack-workspace.mjs"
npm install --ignore-scripts --no-audit --no-fund playwright@1.66.1
export CHROMIUM_PATH=/usr/bin/chromium
# 串行运行；控制台接口用夹具，不安装 CLI 或登录账号。
node "$repo/tests/console.browser.mjs"
node "$repo/tests/workspace-navigation.browser.mjs"
# 只使用回环静态文件，不登录、不启动 Orca、不模拟飞牛网关：
node "$repo/scripts/check-workspace-startup.mjs"
# 以下为另一个模拟环境测试，不可作为现场验收：
openssl req -x509 -newkey rsa:2048 -nodes -keyout key -out cert -subj /CN=localhost
node "$repo/scripts/workspace-browser.mjs" baseline 1
node "$repo/scripts/workspace-browser.mjs" candidate 30
```

两组都用本机 HTTPS HTTP/2 转单次 UDS 连接，注入测试身份并在处理前加 12 ms 延迟模拟重叠。baseline 使用旧 64 连接上限并跳过队列，UI 失败即结束采样。candidate 交替清 HTTP 缓存和普通刷新，保留配对存储。只观察网络事件，不拦截或限制浏览器并发。检查 Add project 可操作、页面非空、同一条当轮握手成功且观测点仍活跃的连接上有双向帧、只读 GET、resume 和 reset 后拒绝访问及隧道关闭。必须有逐轮统计、`Strict navigations` 汇总、`revoked 403 live 0` 且退出码 0。检查点覆盖所有请求成功及应用标识、无待完成资源、异常和帧错误均为零、传输和队列归零；另核对网关累计异常，不把相同累计错误重复算到后续各轮。`elapsedMs` 包含操作检查、稳定等待、只读请求与收尾；`fd` 与内存为模拟器本身的逐轮样本，非生产控制台进程，也不是连续采样峰值。不解密或断言特定 RPC 内容。模拟调用生产工作区模块，未覆盖整包、真实网关、平台鉴权和控制台停用按钮。

获准现场复验后由自动化使用隔离的授权浏览器配置，经真实 HTTPS 控制台进入工作区，使用现场 Chromium 版本按上述两组各 30 次运行，记录协商协议，逐轮核对可操作 UI、只读项目列表、WSS 和零资源 5xx。确认有测试专用会话及停用授权后，从控制台停用并验证旧链接、resume 和 WSS 失效。失败仅保留上述脱敏计数，另对照网关上游与进程资源峰值。

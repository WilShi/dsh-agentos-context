# 文件系统与 OS 权限矩阵

## 推荐目录与原生授权

- Documents 仅作为默认预选项，Desktop/Downloads 需另行选择；预选项本身不读取文件。
- 桌面通过主进程 openDirectory 获取用户在场授权，签发短期、一次性、绑定 scope 的 ticket。renderer 只能提交 ticket，不能自报路径或直接 UPDATE 授权状态。
- macOS 可用的 security-scoped bookmarks/capabilities 仅保留在主进程 broker，不进入 renderer、RPC DTO 或 source manifest。普通 Electron 非 MAS 运行不冒充完整 OS 沙盒。
- revoked/deleted 不会仅凭 UPDATE 复活；重新授权必须经过新的目录选择并创建新 source。ticket 过期、错 scope、重复使用或路径不匹配均拒绝。
- DSH/普通 Web 没有原生票据时不提供授权写入按钮；已有授权可查看和撤权。

## 默认只读与敏感排除

- file source 始终 access=read-only、allowCloudUpload=false，默认 processingPolicy=local-only；不接受写目录或把目录授权解释成云上传。云处理必须另行明确授权。
- 整家目录、系统目录、.ssh/.aws/.gnupg/.config/.git/node_modules/Library 等默认拒绝或排除；.env、密钥、credentials、secret、PEM/P12/PFX/KDBX 等默认排除。
- .tmp/.swp/.part/.partial/.download/.crdownload/.icloud/.placeholder 等临时或不完整文件不读取。
- 云占位文件 deferred，不 readFile、不中止同目录正常文件、不把占位误判为删除；卷离线不生成批量 tombstone，保留下一轮调度，恢复后自动对账。

## 对账与提交原子性

- watch 只标记 dirty，防抖后走同一全量对账；watch 不可用时保留持久化周期对账。后台服务不依赖 sourceAutoStart 或已有 poll 来源启动，sourceAutoStart 只控制初始 job；空启动后首次原生授权即可采集并投影。
- 所有 fetcher 共享持久化 SourceStateStore。hash、deleted、runRecord 与 evidence/job checkpoint 只在 evidence ingest 成功的同一 SQLite 事务提交。公共 SourceFetcherHub.ingest 走 scheduler 或等价原子提交单元，不能绕过该边界。
- commit/fetch 失败在 writer 回滚后统一处理并释放 lease；失败重试不会把新版本或 tombstone 跳过。
- revoked/deleted 先独立持久化并立即取消 queued/in-flight 与 watch；purge 失败不会恢复 active，启动时补建缺失或未完成 purge。
- 读取使用授权路径 open、O_NOFOLLOW（可用时）、fstat 与读后路径/identity 复核，变更时不提交证据。高保证 fd/security-scope 沙盒仍需平台专项验证。

## 出口与 scope

- file source 默认 local-only：processingPolicy 持久化到 document metadata，upload、ensureScopeVectors、reindexDocument 统一拦截；旧 source 文档缺省 deny。只有同步 isLocal===true capability 的 provider 可处理这些内容，远程/未知 provider 零调用，BM25 保留。其他来源不改变现有 provider 行为。
- 远程 embedding 必须另行通过 `sources/grant-cloud` 授权：source/scope、目的地、provider、模型和规范化内容摘要必须一致，内容上限 4 MiB；真实 RouteGrant 只在实际 embedding 前单次消费，provider 的实际模型与 base URL 必须匹配且 provider.pin 固定配置快照，upload/search/reindex/ensureScopeVectors 所有批次均使用固定 provider，重放/撤销/摘要不匹配均拒绝。
- 已验证的 grant 仅通过进程内 capability 传给 projection；无 capability 的上传、reindex、hybrid/backfill 仍保留本地 BM25 降级，远程 provider 零调用。云 grant 不保存正文，nonce 不出现在来源公开配置。
- sources/list、tasks/list 逐条按 authenticated principal scope 过滤，不能通过省略 scopeId 读取其他 scope 的路径或任务。
- 本地授权不包含云处理授权；独立云处理目的地/内容摘要/RouteGrant 未完成前不得远程发送文件内容。

## 平台边界

macOS 当前环境已实测路径、链接、watch、原生 ticket 和本地对账。Windows 保留名、大小写、UNC、长路径、ACL、security-scope 与原生 picker 仍需原生 runner。长路径静态检查不替代 Windows 集成验证，worker/fd 级隔离不等同内核沙盒。

入口：assertSafeFilename、assertSafeRelativePath、assertFileSourceRoot、recommendedFileDirectories、SourceDirectoryWatcher、DirectoryGrantBroker、SourceStateStore。

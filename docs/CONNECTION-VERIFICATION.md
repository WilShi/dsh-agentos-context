# DSH Connection 真实验证

## 范围

`scripts/dsh-connection-e2e-worker.mjs` 使用 DSH 安装包中的真实 `HostConnectionService`、`BrowserAuth`、HTTP bridge、Cordis `Context` 和 `createWebConnectionRpc`。DSH 源码只在 `/tmp` 编译，安装包不被修改；临时 HTTP 服务仅绑定 `127.0.0.1`，凭证存储为内存实现。

## 已验证

- launch token → `303` → authority-bound signed cookie → `client-request/server-response` RPC envelope。
- 实际 owner peer 调用 `agentos-context/v1/runtime/get`，返回 `Running`、revision 7。
- 非 owner peer 被 exact route 拒绝：403。
- 无 cookie：401；坏 JSON：400。
- 伪造 Host：403；跨站 Origin：403；无认证 Host：401。
- `npm run verify:connection` 可由普通 Node 启动临时 Electron 重跑，结果写入 `dsh-connection-e2e-wrapper.log`。

非 macOS 或没有 DSH 桌面安装时，wrapper 输出 `skipped` 和 `nativeExecution=Pending`，不将该情况记为通过。

## HTTPS / Secure cookie

`AGENTOS_CONNECTION_TLS=1 npm run verify:connection`（别名 `npm run verify:connection:tls`）使用临时自签名证书启动真实 HTTPS listener，验证 `Secure` cookie、owner RPC 与相同信任负向用例。

`dsh-connection-tls-e2e.log` 中 `secureCookie=true`、`selfSignedFixture=true`、`productionTls=false`。测试子进程仅为该自签名 fixture 设置 `NODE_TLS_REJECT_UNAUTHORIZED=0`，临时 key/cert 已删除；不据此宣称生产 CA、公网 TLS 或证书轮换已验证。

## CA 签发证书与证书链验证

`AGENTOS_CONNECTION_TLS=1 AGENTOS_CONNECTION_TLS_CA=1 npm run verify:connection`（别名 `npm run verify:connection:tls-ca`）生成临时 CA 和由该 CA 签发的 localhost 服务器证书，客户端通过 `UndiciAgent({connect:{ca}})` 只信任该 CA，未关闭证书校验。

`dsh-connection-tls-ca-e2e-2.log` 中 `secureCookie=true`、`caSignedFixture=true`、`certificateVerification=ca-chain`、`productionTls=false`。临时 CA、服务器 key/cert 已删除；这不是公网 CA 或生产 TLS 部署证明。

## 边界

这是实际 DSH Connection 组件、认证和 loopback carrier 的集成验证，不是生产部署、远程 TLS、多设备会话或真实用户数据库验证。测试使用临时端口、内存凭证和合成 runtime DTO，不读取真实用户数据。

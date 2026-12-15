# 文档与压缩包沙盒

## 解析前硬门禁

- assertSafeArchive 读取 ZIP 中央目录，限制 256 个条目、单条目 16 MiB、总解压 64 MiB、压缩比 200。
- 拒绝目录穿越、绝对路径、驱动器路径、反斜杠路径、非法 UTF-8、符号链接、加密条目、ZIP64、嵌套压缩包和不一致中央目录。
- 恶意上传在调用 officeparser 前失败，不触发解析器或外部命令。

## 解析边界

- officeparser 保持本地 slim 模式、超时、禁用附件提取和 OCR，maxZipEntries=256、maxUncompressedBytes=64MiB、maxTableCells=200000。Worker 仅加载 document-parser-core.mjs 与 web-runtime-compat.js，不加载完整 lib/index.js、宿主 OCR 或记忆服务；Electron 将 Worker/loader/bootstrap 解包到 asar.unpacked。
- 原始二进制和解析器内部状态不进入证据库；只保留有界提取文本和安全元数据。
- 旧上传兼容层将 ARCHIVE_STRUCTURE_INVALID 映射为 DOCUMENT_PARSE_FAILED，直接 assertSafeArchive 仍保留精确错误码。

## 边界

不执行宏、脚本、附件或仓库代码。二进制解析运行在独立 Worker：256 MiB old-space、64 MiB young-space、4 MiB stack、60 秒超时、--no-addons、网络/子进程模块阻断、最小环境变量和终止清理；不把 Worker 级隔离称为内核沙盒，其他平台原生隔离仍需 runner 证据。

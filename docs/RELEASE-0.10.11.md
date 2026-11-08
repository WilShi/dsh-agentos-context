# agentOS context 0.10.11 发布说明

日期：2026-11-08。基线：0.10.10。

## 原生退出崩溃修复

- @huggingface/transformers 升级到 4.3.2，并显式依赖 onnxruntime-node 1.31.1。
- Node/CommonJS 加载路径将 Transformers 的嵌套 ORT 绑定到直接依赖的 1.31.1，避免继续使用 1.21.0/1.30.0 原生库。
- 保留 Electron sharp 去重和 provider dispose；dispose 不再被当作退出崩溃的修复手段。

## 验证

- 独立环境：ORT 1.31.1 + Transformers 4.3.2，384 维 int8 推理后显式 process.exit(0)，退出码 0。
- 插件真实路径：不调用 dispose，384 维 int8 推理后显式 process.exit(0)，退出码 0，无 SIGABRT。
- 包含 0.10.9/0.10.10 的 open-domain 检索修复与原生生命周期改进。

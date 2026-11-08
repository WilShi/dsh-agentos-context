# agentOS context 0.10.10 发布说明

日期：2026-11-08。基线：0.10.9。

## 修复与优化

- 包含 0.10.9 的 open-domain 尾部召回修复：R@10 80.4% → 82.6%，总体 R@10 96.1%，其他类别不回退。
- Transformers pipeline 纳入插件 dispose；host 停止时先关闭向量索引/后端，再释放 ONNX 资源。
- Electron 中复用宿主 sharp，普通 Node 保持独立依赖。

## 验证

- 新增 pipeline dispose 回归；真实 Electron int8 嵌入及 dispose 通过。
- host 停止/重启后检查是否仍产生 mutex crash 日志。

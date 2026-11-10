# agentOS context 0.17.2 发布说明

日期：2026-11-10。基线：0.17.1。

## 效果优先的安全优化

- 默认并行语义、旧数据与图检索，保持原有通道顺序、RRF 和 rankScore。
- semanticSkipIfStrongBm25 默认关闭，避免跳过向量后改变排序；仅显式开启时使用。
- sessionDiversityEnabled 默认关闭；multi-hop 每会话最多 3 条，普通查询最多 2 条，仅显式开启时生效。
- 保留默认证据覆盖与答案质量，不用去重策略换取表面召回率。

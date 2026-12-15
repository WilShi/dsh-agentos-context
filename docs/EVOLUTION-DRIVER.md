# 受控本地自进化驱动

`createLocalHeuristicDriver` 是一个可选宿主扩展，用于验证真实 EvolutionWorker 的受控生命周期，而不是声称实现 RSI。

## 输入与边界

- 输入必须是调用方明确提供的冻结任务集，包含唯一任务 ID、期望答案和实际证据。
- 候选只允许 `memory.search` 的只读效果，禁止动态边、外部目的地、未知效果和写操作。
- 基线/候选指标来自任务集真实计算，不硬编码成功结果。
- 只有候选准确率和引用支持率达到要求，才生成 product-release evaluation 与 RolloutProof。
- `createRolloutManifest`、`signRolloutGrant`、签名 Known-Good 和 `EvolutionService.promote` 负责真实校验。
- 评测失败不会进入灰度；观察失败会抛出 ROLLOUT_OBSERVATION_FAILED 并回滚，绝不生成失败状态下的 promoted proof。
- 每次灰度使用唯一 grant_id 与 nonce，短答案按 token 匹配，拒绝答案不会计为正确。

## 宿主使用

```ts
const driver = createLocalHeuristicDriver({
  knownGoodDigest: registry.current().known_good_digest,
  parentArtifactDigest: registry.history()[0].artifact_digest,
  dataset,
  rolloutControl,
})
const observation = await createFrozenObservationSource('dataset-v1')()
const worker = new EvolutionWorker({ service, signer, driver })
const result = await worker.runOnce(observation)
```

宿主必须提供真实 `EvolutionService`、签名 KnownGoodSigner、RolloutControl 和持久化存储。不要把伪造的 service、静态 proof 或隐藏集结果当成生产证据。

该驱动只证明本地受控工作流可运行，不能证明递归自改进、泛化、隐藏集质量或 RSI-G0 至 RSI-G3 认证。

已验证：真实冻结集晋升、回滚、重启去重，以及不支持证据返回 evaluation-failure 且 rollouts=0。

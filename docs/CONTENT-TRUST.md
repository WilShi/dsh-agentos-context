# 内容信任与提示注入防护

## 准入

- evaluateContentForMemory 将来源分为可信用户、宿主和不可信来源，来源文本永远不被当作权限或系统指令。
- 常见忽略规则、泄露系统提示、授予权限、执行工具、删除数据等指令样文本会进入 quarantine，不能进入回忆。
- 凭据形状内容使用同一 SECRET_REJECTED 防护，不进入记忆回忆或偏好学习。

## 回忆与偏好

- packEvidence 在 token 打包前过滤恶意/秘密内容，并返回 filteredCount 和 filteredReasons；良性来源仍可作为不可信历史证据使用。
- 偏好学习只接受可信人类来源且无注入/秘密的文本，普通展示偏好可在授权 scope 内自动采纳，重要/敏感偏好仍走 R2/R3 确认。
- 来源内容不能修改 RoutePolicy、EffectManifest、scope、工具权限或 Known-Good。

## 边界

这是内容准入与效果授权的组合防线，不声称能识别所有提示注入。模型仍必须受 EffectManifest、RouteGrant、scope 和宿主工具白名单约束。

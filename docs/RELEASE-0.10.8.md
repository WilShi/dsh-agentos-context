# agentOS context 0.10.8 发布说明

日期：2026-11-08。基线：0.10.7。

## 修复

- Electron 中通过 CommonJS 加载 Transformers，并复用宿主已打包的 sharp，避免 profile 的 libvips 与宿主 libvips 重复加载造成 GNotificationCenterDelegate 冲突和 mutex 崩溃。
- 非 Electron/普通 Node 保持插件自身依赖，不绑定具体应用名称或机器路径。

## 验证

- Electron 44.7.0 实测：384 维 int8 嵌入成功，复用宿主 sharp 0.35.5 / libvips 8.18.7，无重复库警告。
- 普通 Node 的本地 int8 嵌入也通过。

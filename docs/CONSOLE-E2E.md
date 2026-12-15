# 控制台真实 E2E

scripts/verify-console-e2e.mjs 使用打包后的 Electron 应用和真实 desktop bridge，不使用静态 HTML 或伪造 RPC。

## 覆盖

- 11 项一级导航与 aria-current。
- Onboarding、命令面板、暂停→恢复→安全停止→恢复的真实状态转换。
- 390px 移动视口、导航开合、横向溢出与所有可见交互目标 44×44px。
- 桌面与移动截图、console error 和 page error 零计数。

## 已修复

- desktop local-host 同时接受短方法名和完整 agentos-context/v1/ 方法名，避免 bridge 重复加前缀。
- standalone 保留 operations 全局类名并显式注入 CSS，避免退化为原生 HTML。
- 移动端控件同时满足最小宽度与高度 44px。

macOS arm64 当前实测；Windows 原生 UI E2E 仍需原生 runner。

# 生命周期与卸载清理

## 安装、升级、恢复

installRelease 先验证归档、解包到临时目录、校验 payload、执行 smoke，再原子写入 state.json；失败时删除新建 release/cache，不覆盖已有状态。recoverRelease 只从已验证缓存恢复，当前损坏时可回退到 previous。

## 卸载默认值

uninstallRelease 默认保留用户数据、release、cache 和恢复元数据，只把 current 置为空；随后可从验证过的缓存重新安装。previous 与 history 保留，重装不会丢失版本链。

- 删除 releases/cache 必须显式设置 removeReleases/removeCache 并关闭 keepRecovery。
- 删除用户数据必须提供 userDataRoot、removeUserData=true 和 confirmation=UNINSTALL_DELETE_USER_DATA。
- 根目录、home、符号链接和 installRoot==userDataRoot 拒绝，避免误删。
- 返回 secureErase=false，不把普通删除称为物理擦除。

## CLI

lifecycle-cli.mjs uninstall --target darwin-arm64 --install-root <dir> [--user-data-root <dir>] [--remove-recovery --remove-releases --remove-cache] [--remove-user-data --confirmation UNINSTALL_DELETE_USER_DATA]

默认演练只使用合成数据，不读取或删除用户数据库。

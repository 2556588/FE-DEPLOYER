# 本地恢复与人工处置

每次发布在用户数据目录 `recovery/<sessionId>.json` 写入恢复 journal。journal 记录项目目录、原始分支/提交、产物和依赖备份路径以及当前 phase。应用重启后只展示 `active`/`failed` 会话。

## 自动恢复

点击恢复会先确认 backup 存在，再恢复产物、`node_modules` 和 Git 分支。恢复动作是幂等的：重复点击不会把当前目录移走，也不会删除唯一的 backup。恢复成功后才清理 session 目录和 journal。

## 远端 uncertain

`uncertain` 不等于失败，也不等于成功。不要立即重复发布或手工删除控制目录。先使用 SSH 检查 manifest 的 `phase`、`artifactSha256`、target、backup 和 release 路径，确认 live target 后再选择：

1. target 已切换且健康：保留版本，清理属于该 owner 的锁和临时文件。
2. target 仍是旧版本且 backup 存在：执行与 manifest 对应的回滚脚本。
3. target 处于混合状态或 backup 不完整：保留发布包，停止自动操作，按站点备份/运维流程恢复。

原地解压策略没有精确回滚能力；健康检查失败时工具会返回 `partialSuccess` 并保留压缩包，必须人工确认文件状态。

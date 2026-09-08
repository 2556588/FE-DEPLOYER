# 远端发布状态机

FE Deployer 的远端事务由 SSH 连接状态和远端 manifest 共同描述。控制目录位于发布目录同级的 `.<basename>.fe-deployer/`，不应由 Web 服务器直接暴露。

```text
preparing -> prepared -> activating -> activated -> verified -> cleaned
                  \-> uncertain
activating -------/       \-> partial（原地解压）
activated -> rolling back -> rolledBack
```

- `preparing`：建立控制目录/锁，上传 `.part` 包并校验 SHA-256、tar 可读性和必需文件。
- `prepared`：stage 或版本目录已经通过校验；此时 replace/atomic/merge 尚未替换 live target，`inplace` 也尚未写入 target。
- `activated`：目录切换或原地叠加解压已完成。
- `verified`：健康检查按配置重试直至成功；随后删除临时文件和锁。
- `rolledBack`：健康检查或切换失败后，确认连接仍可用并恢复真实 backup；如果首次部署前 target 不存在，则删除本次新建 target，恢复为“无目录”状态。已有 target 但缺少 backup 时会报告回滚失败，不会冒险覆盖当前目录。
- `partial`：原地解压已经覆盖部分文件，但没有目录快照，不能声称精确回滚。
- `uncertain`：SSH/进程边界在可能发生 mutation 后中断；客户端不会自动清理、回滚或报告成功，操作员应依据 manifest 和目标目录核对。

锁目录包含 `owner` 文件，只能由创建者释放。发现锁存在时不会静默抢锁；请确认没有正在运行的发布，再人工清理明确的陈旧锁。

# 中心考试登录限流加固与轻量主机内存治理

日期：2026-12-03。

范围：中心考试登录限流、后台过期表回收，以及上海轻量服务器（`110.40.227.224`）双入口更新、旧 SeaweedFS 下线与同机容器内存配额收敛。发布镜像为 `solveflow/exam-web:20261203-login-throttle-gc`。

## 变更摘要

1. **双维度登录限流与过期数据回收**：移除 `exam_app.login_throttle` 中每分钟 100 次的无差别 `global` 行锁；保留每 IP 每分钟 20 次请求上限，新增 15 分钟失败窗口（单 IP 累计失败 20 次、单 IP×单账号 5 次、跨 IP 单账号 20 次），全局 Argon2 并发继续由 `boundedHash`（2 并发 + 16 队列）兜底。`collectGarbage` 新增按主键每批 500 行清理超 1 天限流记录、已过期或注销满 1 小时会话及已过期幂等记录。取舍见[决策](../../.agents/notes/implemented/architecture/2026-12-03-login-throttle-and-auth-gc.md)。
2. **旧存储下线与磁盘释放**：在确认数据库 3,783 个 `ready` 题图对象新旧样本均在轻量 COS 返回 `200` 且当前无活动任务后，停止并删除 `solveflow-exams-storage-1`、`solveflow-exams_storage_data` 卷、未引用的 `chrislusf/seaweedfs:4.52` 镜像及两个异常退出容器（`inspiring_napier`、`distracted_curran`），并将 `storage` 移入 `legacy-storage` profile。
3. **同机内存与 Swap 收敛**：为 SolveFlow 四个 Node 容器显式设置 V8 堆上限与 `MALLOC_ARENA_MAX=2`；在不停止同机 `apex-academy` 的前提下，将其 12 个容器总 `mem_limit` 从 3,584 MiB 压降至 2,576 MiB（`remotion-renderer` 降至 640 MiB、单槽位串行渲染、`shm_size` 与 `/tmp` 各降至 256 MiB，Go/Python/Postgres 同步收敛内存参数）。
4. **入口收敛策略**：保留正式域名入口 `https://solveflow.widesky.top` 与高位端口试用入口 `http://110.40.227.224:18443`，两套栈同步切换至 `20261203-login-throttle-gc`；同时下线明文域名入口 `http://solveflow.widesky.top`（网关恢复 `Caddyfile.existing-tls` 的 `301` HTTPS 跳转并保留 ACME 目录，`http-trial-api` 同步移除 `httpTrialAliases` 域名白名单）。

## 验证结果

- 本地 `pnpm lint`（边界检查与 `docs:check`）、`apps/exam-web` 45 项单测及隔离 PostgreSQL 17 容器 7 项认证/回收回归全部通过（先复现 5 个外部 IP 各发 20 次错误登录触发正常账号 `429`，修复后返回 `200`）。
- 切换前完成 `pg_dump` 自定义格式备份并通过 `pg_restore --list` 校验；滚动更新耗时 25.14 秒，schema 保持 13，切换前后业务计数完全一致（20 用户、14 场次、32 分配、1,289 运行、1,166 展示、3,783 题图）。
- `solveflow-exams-events-1` 启动首轮自动回收后，线上库 `expired_sessions` 由 180 降至 0、`expired_idempotency` 由 20 降至 0，2 条活跃会话与 3,579 条未到期幂等记录完整保留。
- 本机回环与外部公网实测 `https://solveflow.widesky.top/health`、`http://110.40.227.224:18443/health` 均返回 `200 {"ok":true}`；`http://solveflow.widesky.top/health` 返回 `301` 跳转 `https://solveflow.widesky.top/health`（ACME 路径返回 `404` 未被误跳），向 `:18443` 伪造 `Origin: http://solveflow.widesky.top` 返回 `403`；同机 `apex-academy` 12 个容器全部健康，`:18211` 返回 `200`。
- 主机 Swap 占用由 1,329 MiB（67%）降至 457 MiB（23%），释放 872 MiB；系统盘占用由 27 GiB（70%）降至 23 GiB（60%），可用空间增至 16 GiB。

## 未验证项与剩余风险

HTTP 试用入口仍为明文传输；同机仍混布多套服务且共享轻量实例 COS 授权；域名证书（2027-01-29 到期）的 DNS-01 自动续期改造及高并发渲染与考试叠加压测尚未在本轮执行。

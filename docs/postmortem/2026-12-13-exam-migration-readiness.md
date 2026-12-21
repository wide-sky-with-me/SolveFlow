# 中心考试启动检查与腾讯云发布验收

2026-12-13，中心考试平台。腾讯云发布前运行 `20261208-dialog-materials-consistency`，数据库已应用迁移 1–14。上次[发布记录](2026-12-03-login-throttle-and-host-memory.md)只记录到迁移 13。

## 故障与修复

旧版启动只检查迁移 13。在隔离 PostgreSQL 17 上用旧版迁移建立数据库，当前学生入场后读取试卷报 `42P01`，缺少 `exam_app.slot_pending_materials`。补跑[迁移 14](../../packages/db/migrations/0014_exam_shared_materials.sql)后，同一学生和试卷可读。线上迁移表的 14 个版本与文件摘要均匹配，未重放迁移。

[启动入口](../../apps/exam-web/src/server/main.ts)与迁移命令共用[版本清单](../../packages/db/src/migrate.ts)。除 migrate 外，各角色在业务初始化前核对所需版本，缺少版本时退出并记录 `EXAM_MIGRATION_REQUIRED`。原始 SQL、现有迁移记录和数据格式保持不变。

## 隔离验证

Node 24.19.0、pnpm 11.7.0、PostgreSQL 17.11，使用合成图片和假模型。修复前，[启动回归](../../apps/exam-web/src/server/managed.integration.test.ts)在仅含前 13 条记录的迁移表上观察到 bootstrap 成功，预期拒绝的断言失败。修复后 bootstrap 和 worker 均按预期退出。腾讯云新镜像另在无外网的临时数据库中验证，迁移至 13 时 bootstrap、api、worker、events、all 均拒绝启动，migrate 补到 14 后健康检查返回 200，未登录会话返回 401。

全量回归暴露了两类测试数据问题。看板用例在所选场次没有进行中的待处理题时等待超时，现为该场次建立一条失败记录，同时验证目标学生可见、其他场次学生不可见。练习和模型服务用例重复登录同一学生，触发 409 和浏览器等待超时。练习按用例分配学生，模型服务在用例结束时退出登录。保留单会话约束、断言和超时。

`pnpm typecheck`、`pnpm --filter @solveflow/exam-web typecheck` 和 `pnpm exec vitest run --project unit --maxWorkers=2 apps/exam-web` 退出 0，单测 69 项通过。通过 `node scripts/test-managed-exams.mjs --image=postgres:17.11-alpine3.23 --suite=<分组>` 分组执行。首轮 boundaries 和 practice 退出 1，模型配置单独复现登录冲突。修正后各组均有退出 0 的完整结果，去重 296 项。core 已包含 core-ui 和 core-flow，停止重复启动的外层脚本不计入成绩。

| 分组 | 通过数 |
| --- | ---: |
| core、core-ui、core-flow | 61、54、37 |
| boundaries、practice、timing、allocations | 17、5、22、8 |
| models、management、answers、visuals | 10、32、7、36 |
| session-materials、numeric-sim | 4、3 |

## 腾讯云切换

在旧镜像上仅更新服务端入口与数据库包的 index、migrate 编译产物，发布 `solveflow/exam-web:20261213-migration-check`。API、worker、events 使用新镜像，migrate 与 bootstrap 的镜像引用同步。主机 Caddy、PostgreSQL、Redis、COS、前端静态资源和模型配置保持原状。旧 HTTP 试用端口 18443 无监听。

切换时无活动考试、近期在线会话或未结束调用。先以 `pg_dump -Fc` 备份，检查目录中 52 个表数据项，以 `pg_restore` 完整读取归档并核对 SHA-256。北京时间 10:27:39–10:27:56 完成切换与回环检查。前后均有 20 个用户、19 个场次、40 个分配、32 份试卷、2,294 次运行、2,141 个结果、3,849 个就绪媒体对象和 40 条预挂记录。

正式域名健康检查 200，匿名会话 401，HTTP 跳转 HTTPS 为 308。Chrome 的 390 和 1440 像素视口均显示登录页，脚本、样式与本地构建逐字节一致。三个应用容器复核时均为零重启。发布目录 `releases/20261213-migration-check/deployment.json` 记录镜像、配置叠加顺序、回退版本和备份摘要，`shared/frontend-release.json` 指向该回执。需要回退时使用此前的 Compose 文件顺序和 12 月 8 日镜像，保留迁移 14。

## 未验证项与剩余风险

切换前 24 小时有一次校验请求返回 HTTP 400，同一题位随后完成。未重放请求，拒绝原因未确定。未用生产账号登录、调用付费模型、读写真实题图或执行真机与持续负载测试。备份只做归档读回，本次未恢复生产数据。

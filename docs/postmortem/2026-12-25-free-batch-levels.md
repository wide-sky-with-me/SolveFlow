# 自由批次、难度标签与答案配色发布验收

2026-12-25，腾讯云[中心考试](https://solveflow.widesky.top/)发布 `20261225-batch-levels-061956e5`，使用基于 `a931f04` 的工作区构建，尾缀取发布包 SHA-256 前八位。发布包含[自由批次](../subsystems/managed-exam-events.md#自由批次)、[题目难度和核验状态](../subsystems/managed-answer-previews.md#题目难度与核验)以及临时答题的答案配色修复。只切换 API、worker 和 events，保留原有模型、网关和数据服务。

## 改动与验证

[临时答题](../../apps/exam-web/src/browser/practice.tsx)原先把选项固定成黄色。补入核验通过的样例后，Chrome、WebKit 均复现绿色核验徽标配黄色选项，首轮 8 项中 2 项失败。改为复用考试答案摘要。选项和填空随核验结果变色，难度独立显示在“AI 已核验”左侧。难度沿用已发布题目的评分，缺少评分的新题随解题请求一起评估。旧版客户端无需读取新字段。

- Node 24.19.0、pnpm 11.7.0。分别执行 `pnpm --filter @solveflow/contracts build`、`pnpm --filter @solveflow/db build`、`pnpm --filter @solveflow/exam-web build`、`pnpm exec tsc --noEmit`，均退出 0。
- `pnpm exec vitest run --maxWorkers=2 apps/exam-web packages/contracts packages/db` 退出 0，45 个文件 485 项通过。
- 隔离数据库、合成图片和模型替身。按套件分别运行 `node scripts/test-managed-exams.mjs --image=postgres:17.9-alpine3.23 --suite=<套件>`，均退出 0。practice 8、free-batch 4、numeric-sim 14、core-flow 41、visuals 36、answers 7、session-materials 15，共 125 项通过。包含多图批量上传、追加和插题、补图重答、老师跟踪与人工提交。
- 公网健康检查返回 200。未登录请求会话、临时答题管理列表和题目详情均返回 401。Chrome 和 WebKit 均能打开登录页。首页及 14 个脚本、样式文件逐字节匹配。用这些文件在本地拦截接口并返回合成数据，两个浏览器各测浅色、深色主题下的 6 种情况，24 组均通过。包含三档难度、两类待核验答案和缺失评分的已核验答案。

## 腾讯云升级与恢复

首次上传中途断开，断点续传后的摘要与本机一致。先用无外网的 PostgreSQL 17.11 副本恢复原库并两次执行迁移，确认旧镜像的迁移检查仍通过。北京时间 18:57:44 至 18:57:54 切换服务，切换时近十分钟有一个活跃会话，无进行中的考试、临时答题、模型调用或排队任务。停写后备份并应用[迁移 20](../../packages/db/migrations/0020_free_batch_uploads.sql)，前后 11 张业务表行数及控分计划摘要一致。

[原版](2026-12-24-practice-review-release.md)备份位于服务器考试目录的 `shared/backups/20261225-1037-before-batch-levels/`。旧镜像、配置、停写快照和 3,583 张题图已校验，含 4 张临时答题图。3,579 张未变的题图按摘要核对后通过硬链接复用。停写快照也已独立恢复并复跑迁移。回退前先核对发布目录的 `deployment.json` 与切换后的新数据，尤其是自由批次上传记录。

## 未验证项与剩余风险

未登录生产账号、调用付费模型或测试真机。难度为模型估计，新增的简短指令和输出可能增加少量 token，本轮未测实际费用、耗时和难度准确率。备份在同一主机，未验证异机恢复。

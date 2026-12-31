# 临时答题多图导入与自由批次回归

日期：2026-12-27。

范围：基于 `a931f04` 的本地工作区。使用 Node 24、隔离 PostgreSQL 17、合成题图、本地存储和模拟模型响应。浏览器为 Chrome 和 WebKit。

结论：70 项定向检查通过。[临时答题](../subsystems/temporary-photo-practice.md#临时批次)与[正式自由批次](../subsystems/managed-exam-events.md#自由批次)共用导入预览和批量补图。临时任务逐题上传，老师跟踪和持久排队仍属于正式考试。

## 变更与处理

- 原临时相册只能单选，同题多图请求返回 HTTP 415。按[批次决策](../../.agents/notes/implemented/architecture/2026-12-27-practice-batch.md)保留单图即答，增加多图预览和同题补图。模拟模型分别检查解题、核验、修正、再次核验的图片顺序。
- 部分补图存储失败曾使已保存的图片也无法查看。现在失败记录保留保存成功的主图和补图，仅系统管理员能查看。新增浏览器用例曾与直接请求共用登录限流来源，测试分开模拟两类来源，线上限流未改。
- 共用弹窗初次回归时，普通考试省略自由批次标记导致模块导航消失。现在按入口与明确标记判断，普通考试恢复模块选择。
- 对照 Mac 版的[导入](../subsystems/batch-import.md)、[连续拍摄](../subsystems/batch-capture.md)、[顺序调整](../subsystems/batch-order.md)和[批量任务](../subsystems/batch-tasks.md)，考试网页仍缺连续拍摄、裁切旋转、拖动排序、已建题重排删除与整批重试。此次未移植这些独立功能。

## 验证结果

以下命令最终退出码均为 0。集成测试使用 `node scripts/test-managed-exams.mjs --image=postgres:17-alpine --suite=<套件名>`，复测不重复计数。

| 命令或套件 | 最终结果 |
| --- | --- |
| `pnpm build:exam-web` | 共享包、考试前端和服务端构建成功 |
| `pnpm exec vitest run apps/exam-web/src/server/practice.test.ts packages/contracts/src/managed-exam.test.ts` | 33/33，临时任务与契约 |
| [practice](../../apps/exam-web/src/server/practice.integration.test.ts) | 14/14。选 2 张，答题中插 1 题，再追加 1 题。两图同补第 1、3 题，再逐图补第 1、2 题。核对重答次数、图片顺序、停止、提交、刷新和管理员权限。另验 6 人各 30 轮 |
| [free-batch](../../apps/exam-web/src/server/free-batch.integration.test.ts) | 4/4。发布、老师实时跟踪、插题、补图、人工提交及三次导入共 300 题 |
| [session-materials](../../apps/exam-web/src/server/session-and-materials.integration.test.ts) | 15/15。含普通考试模块选择、预挂补图、重试与会话隔离 |
| `pnpm exec vitest run --config vitest.integration.config.ts apps/exam-web/src/server/ui-polish.integration.test.ts -t "UI audit: (practice\|an invalid replacement)"` | 选中 4/4，检查临时答题显示和无效换图，未选中 32 项 |

## 未验证项与剩余风险

未调用真实模型，未使用生产数据，未部署。Mac 版按仓库实现对照，未做 Mac 或手机真机验收。临时批次仅在本页继续，刷新后未上传的题不会留痕，也不会自动重发。正式自由批次的 300 题测试不能证明手机在本页同时保留 300 张大图时的内存表现。

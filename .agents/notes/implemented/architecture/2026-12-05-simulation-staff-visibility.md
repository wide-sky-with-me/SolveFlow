# 管理端与负责教师端控分可视化

日期：2026-12-05。状态：implemented。范围：中心考试控分配置展示、预埋题位记号、落实账本与单选替代分布。

## 背景

2026-12-05云端SAT实盘暴露管理与监考端缺少控分全局可视性：[人员分配弹窗](../../../../apps/exam-web/src/browser/sitting-allocations.tsx)在学生开考后隐藏错题配置；[考试快照与题位详情](../../../../packages/db/src/exam-attempts.ts)未向工作人员投影`answer_plan_items`预埋标记；[教师监控弹窗](../../../../apps/exam-web/src/browser/monitor.tsx)既无控分汇总，也将已生效模拟题混同为黄色“待核验”且未渲染`notAppliedReason`；[任务终态](../../../../packages/db/src/exam-jobs.ts)固定选首个非原选选项导致结果集中落于`A/B`。

## 决定

1. **严格角色投影隔离**：在`snapshot`与`slotDetail`中，仅当调用者具备`admin`、`manager`或`support`角色且`actor.id !== attempt.studentId`（且已通过`scope`权限核查）时，附加可选字段`planAction`与`originalSelectedOptions`；学生本人响应物理省略该字段，杜绝抓包提前获知预埋题号。
2. **配置常驻与四态可视化**：
   - [人员分配列表与调整弹窗](../../../../apps/exam-web/src/browser/sitting-allocations.tsx)新增“控分配置”列，并在学生已开考后保留只读冻结配置回显。
   - [教师监控弹窗](../../../../apps/exam-web/src/browser/monitor.tsx)顶部增加控分落实账本（`计划错 / 已生效 / 未生效 / 人工覆盖 / 待触发`）、“仅看控分题”筛选及明细跳转表；题号网格区分**预埋待答（虚线） / 已生效模拟（含原X→显Y） / 未生效回退 / 人工覆盖**四态；详情面板显式渲染`AI 原选 → 学生展示`及`notAppliedReason`。
3. **确定性伪随机单选替代**：[任务终态](../../../../packages/db/src/exam-jobs.ts)改为按`hash(plan.seed + ':alt:' + slotId)`在全部合法备选选项中确定性选取替代项，消除固定偏向`A/B`的规律且保持重答稳定。

## 放弃的方案

- **前后端共用快照字段仅靠前端隐藏**：学生通过开发者工具仍可读取预埋题号。
- **仅对系统管理员展示而对负责老师隐藏**：负责老师承担盯盘与对非单选题人工补位职责，须享有同等待遇。

## 后果与限制

新增[按难度分配](2026-12-18-difficulty-simulation.md)保留本页的查看权限和原答对照，并区分初始题位与实际生效题位。

- 仅管理员、场次管理员及当前有效负责老师可见控分投影，撤权后即不可访问。
- 历史已完成考试无需迁移，直接基于既有`answer_plan_items`、`answer_presentations`与`run_results`回显。
- 后续[数值填空](2026-12-05-numeric-fill-score-control.md)已支持，简答题仍见[未实装提案](../../proposed/exam-platform/2026-12-05-constructed-response-score-control.md)。

## 验证

已在[综合集成测试](../../../../apps/exam-web/src/server/session-and-materials.integration.test.ts)通过隔离PostgreSQL 17与真实Chrome核验：学生快照及详情零泄漏`planAction`/`originalSelectedOptions`、负责老师可见预埋与原选对比、监控弹窗正确渲染`计划错2 / 已生效1 / 未生效1`、`AI 原选 A → 学生展示`及`控分未生效`提示；既有Chrome/WebKit回归`console: student simulation labels stay in the teacher view`全部通过。

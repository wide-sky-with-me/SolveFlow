# 两类批次共享拍摄、调整与失败重试

日期：2026-12-27。状态：implemented。范围：临时答题和中心考试自由批次。

## 背景

[临时多图](2026-12-27-practice-batch.md)和[正式批次](2026-12-24-free-batch.md)都需要连续拍题、重排已建题目和重试失败题。删除后要保留留痕、消耗和老师原有处理记录，排队中的旧任务不能影响新题。

## 决定

[相机](../../../../apps/exam-web/src/browser/batch-camera.tsx)沿用端侧的[三张缓冲](../../../../packages/image-input/src/capture-buffer.ts)和[取帧](../../../../packages/image-input/src/camera.ts)。正式导入复用上传、建题两个回执，临时拍摄逐张加入页面队列。[失败重试](../../../../apps/exam-web/src/browser/batch-retry.tsx)先确认范围，再沿用各自的单题机制。网络结果不明时停止后续提交。

[调整面板](../../../../apps/exam-web/src/browser/batch-editor.tsx)用稳定的题位 ID 排序。临时队列取消被删除的任务。[正式编辑](../../../../packages/db/src/exam-free-batch.ts)锁定考试，核对原 ID 序列、学生与提交状态，同一事务取消已移除题的未完成任务并为保留题重排。[迁移 22](../../../../packages/db/migrations/0022_free_batch_edit.sql)将历史行留在原表，原关系名改用只展示有效题的可更新视图。待处理统计也关联有效题。

## 放弃的方案

硬删除会破坏留痕和外键。仅按题量判定编辑冲突会漏掉同题量调序。新增整批模型入口会重复实现单题核验、权限和防重。

## 后果与限制

临时待传队列仅在当前页面有效。正式编辑只对未提交的自由批次开放，移除后不回退已经发生的消耗。数据库升级需要核对运行角色对视图和原表的权限，原外键仍指向底表。

## 验证

见[本地验收](../../../../docs/postmortem/2026-12-27-batch-actions.md)、[正式集成测试](../../../../apps/exam-web/src/server/free-batch.integration.test.ts)和[临时集成测试](../../../../apps/exam-web/src/server/practice.integration.test.ts)。

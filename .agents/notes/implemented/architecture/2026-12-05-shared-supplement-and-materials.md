# 一图/多图补多题与中心考试共享材料实现

日期：2026-12-05。状态：implemented。范围：中心考试单题多图首拍、模块共享材料（含未拍预挂与教师代挂）及本地端批量补图优化。

## 背景

源码走查与云端1,666条版本统计显示两类补图痛点：
- **中心考试（`apps/exam-web`）**：SAT单题长表/双栏受限于首拍仅能选单张（被迫二次求解）；ACT/AP一文带多题完全缺少跨题共享材料能力，重复上传会成倍消耗场次存储且无法为后续未拍题提前挂载原文。
- **本地客户端（`apps/mobile`）**：[批量补图工作台](../../../../apps/mobile/src/components/batch-material-workbench.tsx)桌面鼠标扫选顺手，但触屏无区间快选、多图切换丢失选区、格子无卷面题号副标且未绑卡片缺乏明确状态提示。

## 决定

### 1. 中心考试单题多图合拍与模块共享材料

- **单题多图合拍**：放开[学生端](../../../../apps/exam-web/src/browser/student.tsx)首拍与重拍草稿多选及草稿内“继续拍照／追加图片”（首张`primary`，其余`material`，上限8张/8MiB），并补齐“拍照补图”入口。
- **共享材料存储与预挂迁移**：新增[迁移0014](../../../../packages/db/migrations/0014_exam_shared_materials.sql)`exam_app.slot_pending_materials`及[共享材料事务](../../../../packages/db/src/exam-shared-materials.ts)（`POST /api/v2/attempts/:id/materials/images`、`POST /api/v2/attempts/:id/shared-materials`、`POST /api/v2/slots/:id/pending-materials/:assetId/remove`）。支持一图补多题、多图整组同绑及多图逐图独立绑定：
  - 共享图片按学生归属单份写入`media_assets`与对象存储，所有目标题位复用同一`asset_id`；[垃圾回收](../../../../apps/exam-web/src/server/maintenance.ts)与[鉴权读取](../../../../apps/exam-web/src/server/images.ts)同步覆盖待合并预挂表。
  - 已拍题生成新`supplement`版本入队重答；未拍题写入预挂表，待学生首拍提交时在[提交事务](../../../../packages/db/src/exam-attempts.ts)自动合并并清空预挂；[任务领取](../../../../packages/db/src/exam-jobs.ts)优先处理学生当前查看题位（`viewed_slot_id`）。
- **共用真题号区间工作台**：新增[共享材料弹窗](../../../../apps/exam-web/src/browser/shared-materials-dialog.tsx)，同时挂接学生端与教师[监控端](../../../../apps/exam-web/src/browser/monitor.tsx)，提供起止题号区间快选、整组同绑／逐图独立绑定切换与“沿用上一张题号”。

### 2. 本地客户端批量补图优化

- 新增[纯辅助逻辑](../../../../apps/mobile/src/batch-material-helpers.ts)并在[批量补图工作台](../../../../apps/mobile/src/components/batch-material-workbench.tsx)补齐：触屏两点“区间连选”、一键“全选／清空”、多图“沿用上一张”与“同步全部补图”、未绑卡片`待绑题`标签，以及OCR题号与导入序号不一致时的`题N`副标。

## 放弃的方案

- **将`apps/mobile`导入序号矩阵照搬到中心考试**：不支持未拍题预挂载，且手机端逐格点按摩擦高。
- **由AI自动推断相邻题是否共用前图**：换篇边界误判会污染上下文并浪费调用额度。

## 后果与限制

- 中心考试新增数据库迁移14，需在下次部署时执行`migrate`；本地端受限于单题独立删除语义仍按题保存本地图片副本。
- 教师代挂共享材料产生的新任务归入教师复核窗口（`initiated_by`非空），资源仍计入学生本场配额。

## 验证

已在[综合集成测试](../../../../apps/exam-web/src/server/session-and-materials.integration.test.ts)通过隔离PostgreSQL 17验证：单题2图首拍、一图补多题（已拍重答+未拍预挂）、`media_assets`单份存储、GC保护预挂资产、首拍自动合并清空预挂、单张预挂移除、教师代挂多图补多题及学生端读取；已在[移动单测](../../../../apps/mobile/src/batch-material-selection.test.ts)验证区间连选、题号提取与同步全部补图。

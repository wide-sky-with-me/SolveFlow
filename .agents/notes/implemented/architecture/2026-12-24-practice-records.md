# 临时答题留痕

日期：2026-12-24。状态：implemented。范围：中心考试临时答题。

## 背景

[原有流程](2026-11-04-temporary-photo-practice.md)在内存过期或重启后无法查阅。用户要求长期保存题图、识别文字和最终答案，仅系统管理员可查。

## 决定

[独立记录](../../../../apps/exam-web/src/server/practice-records.ts)使用学生与请求标识去重。先登记并保存一份规范化题图，再调用模型。最终结果写入成功后才能返回学生。学生端仍只轮询短期任务。管理员读取正文和图片分别检查当前身份并审计。保存字段见[迁移 19](../../../../packages/db/migrations/0019_practice_records.sql)。

## 放弃的方案

复用正式考试题位会污染分数、进度和监考记录。保存相机原文件会额外保留元数据，占用更多空间。

## 后果与限制

存储不可用时无法正常答题。跨数据库和对象存储的写入可能在中途断开，缺失结果按中断展示，禁止自动重放。长期记录持续占用容量，备份也要包含独立的题图。旧内存任务无法回填。

## 验证

[集成测试](../../../../apps/exam-web/src/server/practice.integration.test.ts)覆盖查看权限、原图内容校验、刷新、重复请求及取消。[任务测试](../../../../apps/exam-web/src/server/practice.test.ts)覆盖存档失败及超时。入口与使用说明见[临时拍题](../../../../docs/subsystems/temporary-photo-practice.md)。

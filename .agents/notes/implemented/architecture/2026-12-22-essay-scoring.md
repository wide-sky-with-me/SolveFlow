# 作文按考种独立评分和模拟目标

日期：2026-12-22。状态：implemented。范围：中心考试作文评分和模拟失分。

## 背景

[主观题决策](2026-12-22-written-assessment.md)保留完整答案。作文重复评分一致仍可能持续低估高分档。ACT 平均后取整，SAT 三栏独立，只按分项总和扣分会让教师看到与目标不同的结果。

## 决定

[考试任务](../../../../apps/exam-web/src/server/worker.ts)只对标准 AP 英语写作模块按题位指定任务，自定义模块按题面判断。单篇作文在[独立核验](../../../../packages/agent/src/pi/writing-review.ts)中按考种和档位取证，区分作答错误和评分高低。ACT 按单阅卷员档位评分后一次换算，原图转录依旧是核验通过条件。TARA 只做任务检查和点评。

[分配](../../../../packages/contracts/src/rubric.ts)保留数字目标的原始分语义。新建单篇 ACT 和 SAT 默认采用带考种标识的写作目标。ACT 达到取整目标即停，SAT 按各项可用分计算。AP 优先达到预算，边缘档只影响往下一个档位的优先级。目标不进入解题或阅卷请求，模拟仅在教师视图计算。

## 放弃的方案

统一加分容易抬高低分文。每篇再请一个模型复评会增加费用和等待。用估分反向改写已发布正文也无法确保正式阅卷结果。

## 后果与限制

现有分配和已保存的核验继续可读。新目标需要配套更新教师端与服务端。ACT 单人换算无法复现两位阅卷人分歧。分配精确只对有效估分成立，正式成绩由考试方决定。

## 验证

覆盖[分项上下限和取整](../../../../packages/contracts/src/rubric.test.ts)、[独立核验](../../../../packages/agent/src/pi/mobile-exams.test.ts)、[建考与教师视图](../../../../apps/exam-web/src/server/numeric-simulation.integration.test.ts)和[官方范文对照](../../../../docs/postmortem/2026-12-22-essay-scoring.md)。

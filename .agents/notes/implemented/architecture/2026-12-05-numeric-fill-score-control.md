# 数值填空题受控控分替换（方案 B）

日期：2026-12-05。状态：implemented。范围：中心考试`numeric`（含SAT SPR）模拟错值生成、服务端门禁、多解顺延与教师端对照展示。

## 背景

中心考试此前仅支持`single-choice`的模拟选项替换。Digital SAT数学模块约四分之一为自填数值题（SPR），按模块盲抽错题位经常落入填空题，导致控分落空。直接用随机数字篡改则面临等价判对（`0.5`与`1/2`、`.50`、`1/3`与`0.333`）、多解不等式碰巧改中另一合法值、越界（概率超出`(0,1)`）及超长超字符集穿帮四类风险。

## 决定

采用**模型结构化伴随错值 + 服务端三道确定性门禁 + 安全兜底**（零额外模型调用，不影响移动端与公网单题版）：

1. **按需提示与可选契约**：在[共享契约](../../../../packages/contracts/src/agent.ts)的`responseFields`新增可选`hasMultipleValidAnswers`与`plausibleWrongValues`（最多3个）；[模型输出归一化](../../../../packages/contracts/src/model-output.ts)清理`null`/空数组/重复项。仅当[Worker](../../../../apps/exam-web/src/server/worker.ts)认领到`purpose='solve'`、`planAction='simulate_alternative'`且模块含`numeric`的任务时，在`message`附加提示，不修改`packages/agent/resources/SYSTEM.md`。
2. **三道服务端确定性门禁**：纯逻辑归属[数值模拟引擎](../../../../packages/contracts/src/numeric-simulation.ts)，由[任务终态](../../../../packages/db/src/exam-jobs.ts)调用：
   - **已核验前置**：`outcome.verified !== true`时绝不替换，防止把错基准改对；
   - **精确有理数与格式门禁**：用`BigInt`精确分数拦截等价写法（`0.5===1/2===.50===2/4`、`0===-0`）及循环小数截断/四舍五入容差（`1/3`对`0.333`/`.3333`、`100/3`对`33.33`），SAT场景同时强制`validSatResponse`长度与字符集校验，并以`hash(seed + ':num:' + slotId)`确定性选取；
   - **安全兜底与多解顺延**：单解题若无合规模型错值，回退保格式规则扰动（整数保号、分数约分、`(0,1)`小数严格留在`(0,1)`）；若`hasMultipleValidAnswers=true`且无合规界外错值，绝不盲改，而是在`exam_attempts`行锁内原子将配额顺延至同模块未拍未跳的`original`题位，无替补时保留原答案并写入`not_applied_reason`。
3. **双端展示隔离**：学生端仅展示纯净替换数值（`answer_text=fakeValue`、`outcome=null`、不附带原`responseValue`）；教研端在[快照与详情](../../../../packages/db/src/exam-attempts.ts)投影`originalResponseValue`，在[监控面板](../../../../apps/exam-web/src/browser/monitor.tsx)展示`AI 原值 → 学生展示`与`模拟错 x→y`。

## 放弃的方案

- **纯规则加减1替代**：无法识别多解不等式范围，且易在模型已有语义错值时失去真实感。
- **二次调用模型生成错值**：增加延迟、配额消耗与失败面。
- **自动替换简答/作文**：开放文本极易前后矛盾，仍保留原提案待后续评估。

## 后果与限制

新入场的模拟模块按[难度分配决策](2026-12-18-difficulty-simulation.md)扩展候选提示范围，沿用本页数值检查。

- 仅覆盖可解析为有理数的`numeric`填空；非数值符号表达式、未核验答案与简答/作文均安全回退并告警老师。
- 多解顺延更新`answer_plan_items.action`，受`exam_attempts FOR UPDATE`串行化保护，不影响历史不可变表。

## 验证

本地通过`numeric-simulation.test.ts`、`agent.test.ts`、`wakeup.test.ts`、`answer-value.test.ts`及隔离PostgreSQL + Chrome的`numeric-sim`与`session-materials`套件验证；线上真实模型产出的`plausibleWrongValues`质量需在实测环境继续观察。

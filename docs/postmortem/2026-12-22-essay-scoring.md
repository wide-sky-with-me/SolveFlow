# 四类考试作文盲评与失分模拟验收

2026-12-22，本地工作区 `06d89db` 上的[主观题版本](2026-12-22-written-assessment.md)为对照。未改线上配置，未部署。

**分配逻辑通过，评分部分达标。** AP 高分文低估缩小，低分文更容易被高估。ACT 和 AP 复评一致性下降。模拟分只用于练习。

## 变更与处理

[独立核验](../../packages/agent/src/pi/writing-review.ts)同时完成分档，按题型区分关键错误与表达瑕疵。[教师端](../subsystems/managed-exam-simulation.md#主观题按分值模拟)模拟失分，保留完整答案。初次 ACT 整题核验的精简格式少了原图转录检查，恢复后重测，缺检查仍返回未完成。

通过 `solveOnDevice` 用 `deepseek-flash-guan` 作答、`gpt-6.2-sol` 核验，同模型、同题图，最多 4 路，单项上限 210 秒。范文剔除分数和评语，两轮独立评分。首轮对官方，复评检查整篇所有分项是否相同，未出分算未命中，绝对误差只计有效分。核验结论和得分分开统计。

## 验证结果

### 材料和口径

- [AP English Language 历年题及样文](https://apcentral.collegeboard.org/courses/ap-english-language-and-composition/exam/past-exam-questions)取 2025 两套及 2026 一套，每套综合、修辞、论证各三篇。[6 分制](https://apcentral.collegeboard.org/media/pdf/ap26-sg-english-language.pdf)按总分比较，高分从 5 分起。
- [ACT 六篇](https://www.act.org/content/act/en/products-and-services/the-act/test-preparation/writing-sample-essays.html)覆盖[四项 1～6 档](https://www.act.org/content/dam/act/unsecured/documents/Writing-Test-Scoring-Rubric.pdf)。系统分项除二与范文比较。模拟时参考分乘二，按[四项平均取整](https://www.act.org/content/act/en/products-and-services/the-act/scores/writing-test-scores.html)估算。高分取均分至少 5。
- [SAT School Day 官方教师指南附录 B](https://satsuite.collegeboard.org/media/pdf/redesigned-sat-k12-teacher-implementation-guide.pdf#page=100)取九篇。阅读、分析、写作各 1～4。为筛选高分子集取三项合计至少 10，产品不合成 SAT 作文总成绩。
- [TARA 写作不设官方分数](https://esat-tmua.ac.uk/about-the-tests/tara/)。按[例题第 17 页](https://uat-wp.s3.eu-west-2.amazonaws.com/wp-content/uploads/2026/06/08142344/TARA_Question_Guide.pdf#page=17)自拟缺反方论证与跑题各一份。两组均 4/4 次指出问题并提供评语。完整作答 608 → 610 词，均通过核验。

### 评分准确率与重复性

AP 比整篇总分，ACT、SAT 比各分项。误差取平均绝对值，高分偏差取估分减参考分的平均。重复一致要求两轮整篇所有分项相同。

| 考种 | 与官方完全吻合 | 误差 | 高分偏差 | 重复一致 |
| --- | ---: | ---: | ---: | ---: |
| AP | 9/27 → 11/27 | 1.15 → 0.74 | −2.30 → −0.90 | 26/27 → 25/27 |
| ACT | 7/24 → 10/24 | 0.75 → 0.75 | −1.50 → −1.38 | 4/6 → 3/6 |
| SAT | 12/27 → 17/27 | 0.56 → 0.37 | −1.00 → −0.50 | 8/9 → 8/9 |

AP 相差最多 1 分的由 17 增至 23 篇。10 篇高分中由 1 增至 9 篇，证据与评论合计少给 16 → 8 分，思想深度净少给 7 → 1 分。9 篇 3 分及以下作文完全吻合从 7 降为 3 篇，平均高估 0.78 分。原流程有 1 篇无分。单看 2025 年 18 篇，完全吻合 6 → 7 篇，平均误差 1.18 → 0.72。ACT 和 SAT 高分各仅两篇。AP 复评一致 92.6%，达到 90% 目标。完全吻合 40.7%、误差不超过 1 分 85.2%，未达预期的 65%、90%。平均绝对误差和高分低估也超过预期的 0.6 和 0.5 分。

42 篇范文首评共 132 个分项，其中与官方相同的由 73 增至 87 个。所有分项与官方一致的由 11 增至 14 篇，两次分项一致由 38 降至 36 篇。ACT 官方最高档范文四项均为 6，首评四项均为 4。SAT 最高档范文从 3/3/3 改善为 4/4/3。

按考种整体选择规则。细化档位后，AP 高分低估扩大至 1.20 分。ACT 两种详细说明把高分平均偏差缩到 0 和 −0.38，但低分偏高，整体误差增至 0.92 和 0.96。两者均保留简版，SAT 保留细分说明。相同样本不能当独立验证集。

### 模拟失分

按首轮分项组合练习。AP 同卷同字母的三篇拼为一组，9 组各测 0～18 分失分。ACT 六篇各测 2～12，SAT 九篇各测 64 组三项目标。共 813 例。原流程只认合计失分，ACT 以 48 减目标的四倍、SAT 以 12 减三项目标之和近似。按原流程自己的合计标准，可达的 302 例全部完成。

- 固定用参考分作起点，339 个可达目标按新口径核算，原流程完成 205 个，新流程 339 个。差异全在 SAT，三项目标同时命中 47 → 181 个。
- 按各自 AI 估分可达的目标，原流程命中 149/196，新流程 313/313。两边共同可达的 196 个，新流程全部完成。新流程中 AP 122、ACT 35、SAT 156 个完成，另 500 个因起点过低提示超额。
- 用 AI 估分安排扣分，把相同扣分逐项套到参考分，最低扣至各项下限。参考可达的 339 个目标中，回放命中 41 → 138 个。再要求 AI 端也达标，只有 27 → 110 个。估分误差会改变是否可达及所需扣分，不能据此承诺实考成绩。
- 另用合成分项穷举 ACT 161,051 和 SAT 4,096 种起点和目标，验证上下限、取整所需最小扣分及超额提示。

### 用时与费用

| 场景 | 平均秒数 | 中位秒数 | 合计实扣人民币 |
| --- | ---: | ---: | ---: |
| 范文评分各 84 次 | 10.78 → 8.70 | 9.49 → 7.09 | 10.829414 → 9.550930 |
| 完整答题各 8 次 | 53.16 → 42.23 | 46.90 → 40.97 | 2.464416 → 1.117084 |

完整答题从调用到核验结束，含重答，不含拍照、上传与排队。AP 2025 第二套第 2、3 题和 2026 三题，另三类各一题。两组均 8/8 通过，调用 29 → 24 次。3 题变慢，最大增幅 6.11 秒。剔除原流程花费最高的 AP 综合写作与 SAT 后，余下 6 题均时 42.87 → 40.63 秒，合计 0.711 → 0.693 元。各题仅一次，分批运行，不能推断固定降幅。

两组各 96 项含 TARA 负例，实扣 13.766540 → 10.854718 元。另 158 项调试实扣 18.674036 元。按[平台账单](https://doc.dmxapi.cn/key-yuer.html)逐笔核对 416 笔共 43.295294 元，解题 1.222882 元，核验 42.072412 元。另一次中间方案首包超时未查到额外扣费。本地 `exports/solveflow-essay-comparison.csv` 和 `exports/solveflow-essay-budget.csv` 保留脱敏明细，试跑不计入对照。

### 工程验证

运行 `pnpm build:workspace`、`pnpm exec tsc --noEmit`、`pnpm exec vitest run --maxWorkers=2`，2,586 项通过。运行 `pnpm --filter @solveflow/exam-web build` 和 `node scripts/test-managed-exams.mjs --image=postgres:17.11-alpine3.23 --suite=numeric-sim`，隔离数据库和 Chrome 共 11 项通过，覆盖配置重开、分项明细和学生隔离。选定规则后重建 Agent 和考试 Web、检查类型。用同一 Vitest 命令指定 `packages/agent/src/pi packages/contracts/src/rubric.test.ts apps/exam-web/src/server/wakeup.test.ts`，455 项全部通过。离线比对 58 份首请求，除随机标识外内容一致。上述命令均退出 0。

## 未验证项与剩余风险

仅 AP 跨年。ACT、SAT 各一题，TARA 未做数字评分。样文参与调试，结果为样本内对照。未测试线上负载、真实考生与正式阅卷。

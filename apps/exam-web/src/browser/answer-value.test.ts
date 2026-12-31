import { describe, expect, it } from 'vitest';
import { answerExplanation, answerValue, questionExcerpt } from './answer-value.js';

describe('student answer cards', () => {
  it('keeps the first sentence short without splitting decimals or a leading question number', () => {
    expect(questionExcerpt('  8. What is 1.25 + 2? Show your work.')).toBe('What is 1.25 + 2?');
    expect(questionExcerpt('如图，边长为 3.5。求面积。')).toBe('如图，边长为 3.5。');
    expect(questionExcerpt('## A sample of 3.2 g was\nmeasured. Find its volume.')).toBe('A sample of 3.2 g was measured.');
    expect(questionExcerpt('题'.repeat(80))).toBe('题'.repeat(64)+'…');
    expect(questionExcerpt('  ')).toBe('');
  });
  it('folds explanations only when the answer itself can still be read', () => {
    const reason = '将各底数分解为质因数后，得到所求结果。';
    expect(answerExplanation({answer:reason, selectedOptions:['C']})).toBe(reason);
    expect(answerExplanation({answer:reason, responseValue:'29'})).toBe(reason);
    expect(answerExplanation({answer:'B. 4', selectedOptions:['B']})).toBeNull();
    expect(answerExplanation({answer:'29', responseValue:'29'})).toBeNull();
    expect(answerExplanation({answer:reason})).toBeNull();
    expect(answerExplanation({answer:'An essay. '.repeat(100)})).toBeNull();
  });
});

describe('compact non-choice answers', () => {
  it('prefers the published structured value and never treats an option as a fill answer', () => {
    expect(answerValue({ answer: '由计算得到答案。', selectedOptions: null, responseValue: '29' })).toBe('29');
    expect(answerValue({ answer: '解释', selectedOptions: ['B'], responseValue: '29' })).toBeNull();
    expect(answerValue({ answer: '解释', selectedOptions: null, responseValue: '0' })).toBe('0');
  });
  it('reads explicit final result lines in historical answers without taking an explanation prefix', () => {
    expect(answerValue({ answer: '由公式得到两个根。\n\n**结果：$29$**', selectedOptions: null })).toBe('$29$');
    expect(answerValue({ answer: 'Compute the roots.\n\n**Result:** $-3/2$', selectedOptions: null })).toBe('$-3/2$');
    expect(answerValue({ answer: '分析数据。\n答案：sodium chloride', selectedOptions: null })).toBe('sodium chloride');
    expect(answerValue({ answer: '29', selectedOptions: [] })).toBe('29');
    expect(answerValue({ answer: '说明：初次答案：12\n\n最终答案：13', selectedOptions: null })).toBe('13');
  });
  it('does not guess a number from calculations or turn an essay into a highlighted answer', () => {
    expect(answerValue({ answer: 'By the formula, x = 2 + 3 = 5. This establishes the result.', selectedOptions: null })).toBeNull();
    expect(answerValue({ answer: '数据已经计算完毕，但是还需要补充表格才能确认。', selectedOptions: null })).toBeNull();
    expect(answerValue({ answer: '先试 $x=3$，再试 $x=4$。', selectedOptions: null })).toBeNull();
    expect(answerValue({ answer: '第一段论述。\n\n第二段论述。', selectedOptions: null })).toBeNull();
  });
  it('keeps fractions, units and plain text, and rejects ambiguous or excessive final blocks', () => {
    expect(answerValue({ answer: '结果：\\(\\frac{5}{3}\\)', selectedOptions: null })).toBe(String.raw`\(\frac{5}{3}\)`);
    expect(answerValue({ answer: '答案：12 cm', selectedOptions: null })).toBe('12 cm');
    expect(answerValue({ answer: 'Na2CO3', selectedOptions: null })).toBe('Na2CO3');
    expect(answerValue({ answer: '6.02e23', selectedOptions: null })).toBe('6.02e23');
    // Simulated numeric fill-in presentations omit responseValue and store the bare substituted value in answer.
    expect(answerValue({ answer: '12', selectedOptions: null })).toBe('12');
    expect(answerValue({ answer: '-3/2', selectedOptions: null })).toBe('-3/2');
    expect(answerValue({ answer: '.25', selectedOptions: null })).toBe('.25');
    expect(answerValue({ answer: '-.5', selectedOptions: null })).toBe('-.5');
    expect(answerValue({ answer: '答案：A\n答案：B', selectedOptions: null })).toBeNull();
    expect(answerValue({ answer: '**结果：' + 'a'.repeat(100) + '**', selectedOptions: null })).toBeNull();
  });
});

it('recognizes standalone TeX in historical answers without summarizing code, paths or prose', () => {
  for (const value of [
    String.raw`\frac{2x+1}{x-1}`, String.raw`-\dfrac{\sqrt{x^2+1}}{2}`,
    String.raw`\sqrt[3]{\frac{x}{y}}`, String.raw`x=\tfrac{1}{2}\pi`,
  ]) expect(answerValue({ answer: value })).toBe(value);
  for (const answer of [
    String.raw`\frac{1}`, String.raw`\frac{1}{2`, String.raw`\sqrt{}`,
    String.raw`C:\frac{1}{2}`, String.raw`\\frac{1}{2}`, String.raw`\frac{a}{b} is the result`,
    String.raw`\frac{1}{2}\href{https://example.org}{x}`, '`\\frac{1}{2}`',
    String.raw`\frac{\unknown}{2}`, String.raw`\frac{1}{ }`, String.raw`\frac{here is text}{2}`,
    String.raw`\frac{1}{2} 与 $12`, String.raw`\frac{1}{2} + $x$`,
  ]) expect(answerValue({ answer })).toBeNull();
});

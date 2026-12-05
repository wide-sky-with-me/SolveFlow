import { expect, it } from 'vitest';
import { normalizeMathDelimiters } from './math-text.js';

it('prepares model delimiters and bare arithmetic without changing numbers or currency', () => {
  const text = String.raw`由 \(x=\frac{-7+\sqrt{29}}{2}\) 得到 \(k=29\)。计算 42.50\div 10=4.25。$12 each or $20 per pair.`;
  const normalized = normalizeMathDelimiters(text, { bareArithmetic: true });
  expect(normalized).toBe(String.raw`由 $x=\frac{-7+\sqrt{29}}{2}$ 得到 $k=29$。计算 $42.50\div 10=4.25$。\$12 each or \$20 per pair.`);
  expect(normalizeMathDelimiters(String.raw`42.50\div 10=4.25`)).toBe(String.raw`42.50\div 10=4.25`);
});

it('does not wrap code, file paths or already-delimited formulas again', () => {
  const text = String.raw`普通 C:\div\files；` + '`42.50\\div 10=4.25`\n```tex\n\\(literal\\)\n```\n' + String.raw`$42.50\div 10=4.25$；\[y=\sqrt{x}\]`;
  expect(normalizeMathDelimiters(text, { bareArithmetic: true })).toBe(String.raw`普通 C:\div\files；` + '`42.50\\div 10=4.25`\n```tex\n\\(literal\\)\n```\n' + '$42.50\\div 10=4.25$；\n$$\ny=\\sqrt{x}\n$$\n');
});

it('isolates multiline compact display math delimiters without disturbing escaped dollars or unclosed fences', () => {
  const compact = [
    'The table shows three values of $x$ and $f(x)$:',
    '',
    '$$\\begin{array}{c|c}',
    'x & f(x)\\\\\\hline',
    '0 & \\$6\\\\',
    '1 & 3',
    '\\end{array}$$',
    '',
    'For the function $f$, which equation could define $f$?',
  ].join('\n');
  expect(normalizeMathDelimiters(compact, { bareArithmetic: true })).toBe([
    'The table shows three values of $x$ and $f(x)$:',
    '',
    '$$',
    '\\begin{array}{c|c}',
    'x & f(x)\\\\\\hline',
    '0 & \\text{\\char36}6\\\\',
    '1 & 3',
    '\\end{array}',
    '$$',
    '',
    'For the function $f$, which equation could define $f$?',
  ].join('\n'));
  expect(normalizeMathDelimiters('$$unclosed\nFor $f$?')).toBe('$$unclosed\nFor $f$?');
});

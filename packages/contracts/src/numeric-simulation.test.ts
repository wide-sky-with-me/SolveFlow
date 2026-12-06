import { describe, expect, it } from 'vitest';
import { validSatResponse } from './response-format.js';
import {
  areNumericallyDistinct,
  generateFallbackNumericWrongValues,
  isValidSimulatedNumeric,
  parseNumericRational,
  selectSimulatedNumericValue,
} from './numeric-simulation.js';

describe('parseNumericRational', () => {
  it('parses integers, decimals, leading-dot decimals, negatives and fractions exactly', () => {
    expect(parseNumericRational('42')).toEqual({ num: 42n, den: 1n });
    expect(parseNumericRational('-0')).toEqual({ num: 0n, den: 1n });
    expect(parseNumericRational('0.5')).toEqual({ num: 1n, den: 2n });
    expect(parseNumericRational('.50')).toEqual({ num: 1n, den: 2n });
    expect(parseNumericRational('2/4')).toEqual({ num: 1n, den: 2n });
    expect(parseNumericRational('-3/6')).toEqual({ num: -1n, den: 2n });
    expect(parseNumericRational('-12.25')).toEqual({ num: -49n, den: 4n });
    expect(parseNumericRational('5.')).toEqual({ num: 5n, den: 1n });
  });

  it.each(['', ' ', '1/0', '1 1/2', '50%', '$12', '1,000', '2pi', 'x+1', '1e3', 'NaN'])(
    'rejects non-standard numeric string %j',
    value => {
      expect(parseNumericRational(value)).toBeNull();
    },
  );
});

describe('areNumericallyDistinct', () => {
  it.each([
    ['0.5', '1/2'],
    ['0.5', '.50'],
    ['0.5', '2/4'],
    ['-3/6', '-0.5'],
    ['0', '-0'],
    ['0', '0/5'],
    ['1/3', '0.333'],
    ['1/3', '.3333'],
    ['1/3', '0.334'],
    ['2/3', '0.666'],
    ['2/3', '0.667'],
    ['2/3', '.6667'],
    ['1/6', '0.166'],
    ['1/6', '0.167'],
    ['1/7', '0.142'],
    ['1/7', '0.143'],
    ['100/3', '33.33'],
    ['1000/3', '333.3'],
  ])('treats %s and %s as equivalent or within SAT SPR tolerance', (a, b) => {
    const ra = parseNumericRational(a);
    const rb = parseNumericRational(b);
    expect(ra).not.toBeNull();
    expect(rb).not.toBeNull();
    expect(areNumericallyDistinct(ra!, rb!)).toBe(false);
  });

  it.each([
    ['1000', '999'],
    ['24', '12'],
    ['0.5', '0.25'],
    ['1/3', '2/3'],
    ['1/3', '1/4'],
    ['100/3', '33'],
    ['0.005', '0.015'],
    ['-5', '5'],
  ])('treats %s and %s as strictly distinct', (a, b) => {
    const ra = parseNumericRational(a);
    const rb = parseNumericRational(b);
    expect(areNumericallyDistinct(ra!, rb!)).toBe(true);
  });
});

describe('isValidSimulatedNumeric', () => {
  it('enforces SAT SPR length/charset, distinctness and rejects negative zero or trailing dot', () => {
    expect(isValidSimulatedNumeric('12', '24', { satSpr: true })).toBe(true);
    expect(isValidSimulatedNumeric('-12.5', '12.5', { satSpr: true })).toBe(true);
    expect(isValidSimulatedNumeric('.25', '0.5', { satSpr: true })).toBe(true);
    expect(isValidSimulatedNumeric('123456', '24', { satSpr: true })).toBe(false);
    expect(isValidSimulatedNumeric('-123456', '24', { satSpr: true })).toBe(false);
    expect(isValidSimulatedNumeric('12.345', '24', { satSpr: true })).toBe(false);
    expect(isValidSimulatedNumeric('123456', '24', { satSpr: false })).toBe(true);
    expect(isValidSimulatedNumeric('-0', '1', { satSpr: true })).toBe(false);
    expect(isValidSimulatedNumeric('5.', '4', { satSpr: true })).toBe(false);
    expect(isValidSimulatedNumeric('+5', '4', { satSpr: false })).toBe(false);
    expect(isValidSimulatedNumeric('1/2', '0.5', { satSpr: true })).toBe(false);
    expect(isValidSimulatedNumeric('0.333', '1/3', { satSpr: true })).toBe(false);
  });
});

describe('generateFallbackNumericWrongValues (Plan A)', () => {
  it.each(['0', '1', '-1', '5', '24', '-42', '99999', '-99999'])(
    'generates valid SAT SPR sign-preserving integer fallbacks for %s',
    truth => {
      const list = generateFallbackNumericWrongValues(truth, { satSpr: true });
      expect(list.length).toBeGreaterThan(0);
      for (const item of list) {
        expect(validSatResponse(item)).toBe(true);
        expect(isValidSimulatedNumeric(item, truth, { satSpr: true })).toBe(true);
        if (Number(truth) > 0) expect(Number(item)).toBeGreaterThan(0);
        if (Number(truth) < 0) expect(Number(item)).toBeLessThan(0);
        if (Number(truth) === 0) expect(Number(item)).toBeGreaterThan(0);
      }
    },
  );

  it.each(['3/4', '-4/3', '1/2', '1/3', '7/12', '5/2'])(
    'generates valid SAT SPR reduced fraction fallbacks for %s',
    truth => {
      const list = generateFallbackNumericWrongValues(truth, { satSpr: true });
      expect(list.length).toBeGreaterThan(0);
      const t = parseNumericRational(truth)!;
      const inUnit = t.num > 0n && t.num < t.den;
      for (const item of list) {
        expect(validSatResponse(item)).toBe(true);
        expect(item).toContain('/');
        expect(isValidSimulatedNumeric(item, truth, { satSpr: true })).toBe(true);
        const c = parseNumericRational(item)!;
        if (inUnit) {
          expect(c.num > 0n && c.num < c.den).toBe(true);
        }
      }
    },
  );

  it.each(['0.35', '0.05', '0.95', '0.5', '.125', '0.005'])(
    'keeps unit-interval decimals strictly inside (0, 1) for %s',
    truth => {
      const list = generateFallbackNumericWrongValues(truth, { satSpr: true });
      expect(list.length).toBeGreaterThan(0);
      for (const item of list) {
        expect(validSatResponse(item)).toBe(true);
        expect(isValidSimulatedNumeric(item, truth, { satSpr: true })).toBe(true);
        const n = Number(item);
        expect(n).toBeGreaterThan(0);
        expect(n).toBeLessThan(1);
      }
    },
  );

  it.each(['12.5', '-0.25', '1.25', '-3.5'])(
    'preserves sign and valid SAT SPR format for non-unit decimal %s',
    truth => {
      const list = generateFallbackNumericWrongValues(truth, { satSpr: true });
      expect(list.length).toBeGreaterThan(0);
      for (const item of list) {
        expect(validSatResponse(item)).toBe(true);
        expect(isValidSimulatedNumeric(item, truth, { satSpr: true })).toBe(true);
        expect(Math.sign(Number(item))).toBe(Math.sign(Number(truth)));
      }
    },
  );
});

describe('selectSimulatedNumericValue (Plan B)', () => {
  it('refuses to simulate when verified is false', () => {
    const res = selectSimulatedNumericValue({
      trueValue: '24',
      satSpr: true,
      verified: false,
      plausibleWrongValues: ['12', '48'],
      selectorHash: 7,
    });
    expect(res).toEqual({ applied: false, deferrable: false, reason: '原答案尚未通过核验，不自动替换数值。' });
  });

  it('prefers valid model distractors, filters traps/duplicates, and selects deterministically by selectorHash', () => {
    const input = {
      trueValue: '0.5',
      satSpr: true,
      verified: true,
      plausibleWrongValues: ['1/2', '.50', '123456', '0.25', '1/4', '0.75'],
    };
    const r0 = selectSimulatedNumericValue({ ...input, selectorHash: 0 });
    const r1 = selectSimulatedNumericValue({ ...input, selectorHash: 1 });
    const r2 = selectSimulatedNumericValue({ ...input, selectorHash: 2 });
    expect(r0).toEqual({ applied: true, value: '0.25', source: 'model' });
    expect(r1).toEqual({ applied: true, value: '0.75', source: 'model' });
    expect(r2).toEqual({ applied: true, value: '0.25', source: 'model' });
  });

  it('rejects repeating-decimal approximations from model and selects genuine wrong distractor', () => {
    const res = selectSimulatedNumericValue({
      trueValue: '1/3',
      satSpr: true,
      verified: true,
      plausibleWrongValues: ['0.333', '.3333', '2/3'],
      selectorHash: 0,
    });
    expect(res).toEqual({ applied: true, value: '2/3', source: 'model' });
  });

  it('falls back to Plan A when model distractors are absent or all invalid and question is single-answer', () => {
    const res = selectSimulatedNumericValue({
      trueValue: '0.35',
      satSpr: true,
      verified: true,
      plausibleWrongValues: ['7/20', '0.350'],
      selectorHash: 3,
    });
    expect(res.applied).toBe(true);
    if (res.applied) {
      expect(res.source).toBe('fallback');
      expect(validSatResponse(res.value)).toBe(true);
      expect(Number(res.value)).toBeGreaterThan(0);
      expect(Number(res.value)).toBeLessThan(1);
    }
  });

  it('uses valid model out-of-range distractor on multi-answer questions, and refuses rule fallback when none pass', () => {
    const ok = selectSimulatedNumericValue({
      trueValue: '7',
      satSpr: true,
      verified: true,
      hasMultipleValidAnswers: true,
      plausibleWrongValues: ['3', '4'],
      selectorHash: 1,
    });
    expect(ok).toEqual({ applied: true, value: '4', source: 'model' });

    const refused = selectSimulatedNumericValue({
      trueValue: '7',
      satSpr: true,
      verified: true,
      hasMultipleValidAnswers: true,
      plausibleWrongValues: ['7.0', '123456'],
      selectorHash: 0,
    });
    expect(refused).toEqual({
      applied: false,
      deferrable: true,
      reason: '本题允许多个合法数值且缺少可靠界外错值，不自动替换。',
    });
  });

  it('fails safely on unparseable symbolic expressions', () => {
    const res = selectSimulatedNumericValue({
      trueValue: '2\\pi',
      satSpr: false,
      verified: true,
      selectorHash: 0,
    });
    expect(res.applied).toBe(false);
  });
});

// Decision: .agents/notes/implemented/architecture/2026-12-05-numeric-fill-score-control.md
import { validSatResponse } from './response-format.js';
export { validSatResponse };

export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

export interface NumericSimulationInput {
  readonly trueValue: string | null | undefined;
  readonly satSpr: boolean;
  readonly verified: boolean;
  readonly hasMultipleValidAnswers?: boolean | undefined;
  readonly plausibleWrongValues?: readonly string[] | undefined;
  readonly selectorHash: number;
}

export type NumericSimulationResult =
  | { readonly applied: true; readonly value: string; readonly source: 'model' | 'fallback' }
  | { readonly applied: false; readonly deferrable: boolean; readonly reason: string };

function absBigInt(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = absBigInt(a);
  let y = absBigInt(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function reduceRational(num: bigint, den: bigint): Rational {
  if (den === 0n) throw new Error('ZERO_DENOMINATOR');
  const sign = den < 0n ? -1n : 1n;
  const n = num * sign;
  const d = den * sign;
  if (n === 0n) return { num: 0n, den: 1n };
  const g = gcdBigInt(n, d);
  return { num: n / g, den: d / g };
}

function isTerminatingDecimalDenominator(den: bigint): boolean {
  let d = absBigInt(den);
  while (d % 2n === 0n) d /= 2n;
  while (d % 5n === 0n) d /= 5n;
  return d === 1n;
}

function rationalKey(r: Rational): string {
  return `${r.num}/${r.den}`;
}

/** Exact BigInt rational parser for standard integer, decimal, and fraction values. */
export function parseNumericRational(raw: string): Rational | null {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return null;

  if (/^[+-]?\d+$/.test(s)) {
    return reduceRational(BigInt(s), 1n);
  }

  const fracMatch = /^([+-]?\d+)\/(\d+)$/.exec(s);
  if (fracMatch) {
    const p = BigInt(fracMatch[1]!);
    const q = BigInt(fracMatch[2]!);
    if (q === 0n) return null;
    return reduceRational(p, q);
  }

  const decMatch = /^([+-]?)(?:(\d+)\.(\d*)|\.(\d+))$/.exec(s);
  if (decMatch) {
    const sign = decMatch[1] === '-' ? -1n : 1n;
    const intPart = decMatch[2] ?? '0';
    const fracPart = decMatch[3] ?? decMatch[4] ?? '';
    const digits = BigInt((intPart || '0') + fracPart);
    const den = 10n ** BigInt(fracPart.length);
    return reduceRational(sign * digits, den);
  }

  return null;
}

/** Rejects exact rational equivalents and SAT SPR repeating-decimal truncations/roundings. */
export function areNumericallyDistinct(a: Rational, b: Rational): boolean {
  if (a.den === 1n && b.den === 1n) {
    return a.num !== b.num;
  }
  const diffNum = absBigInt(a.num * b.den - b.num * a.den);
  if (diffNum === 0n) return false;
  const diffDen = a.den * b.den;
  // Block absolute differences <= 1e-3 when non-integers are involved (e.g. 1/3 vs 0.333 / .3333, 2/3 vs 0.666).
  if (diffNum * 1000n <= diffDen) return false;
  // Block SAT SPR truncated/rounded non-terminating decimals at larger magnitudes (e.g. 100/3 vs 33.33, 1000/3 vs 333.3).
  if (!isTerminatingDecimalDenominator(a.den) || !isTerminatingDecimalDenominator(b.den)) {
    const absANum = absBigInt(a.num) * b.den;
    const absBNum = absBigInt(b.num) * a.den;
    const maxNum = absANum >= absBNum ? absANum : absBNum;
    if (maxNum > 0n && diffNum * 200n <= maxNum) return false;
  }
  return true;
}

/** Deterministic gate checking format, parseability, non-negative-zero, SAT SPR length, and distinctness. */
export function isValidSimulatedNumeric(
  candidate: string,
  trueValue: string,
  options: { readonly satSpr: boolean },
): boolean {
  const cand = candidate.trim();
  const truth = trueValue.trim();
  if (!cand || cand !== candidate.trim() || /\s/.test(cand)) return false;
  if (/\.$/u.test(cand) || /^\+/.test(cand)) return false;
  if (options.satSpr && !validSatResponse(cand)) return false;
  const candRat = parseNumericRational(cand);
  const trueRat = parseNumericRational(truth);
  if (!candRat || !trueRat) return false;
  if (candRat.num === 0n && cand.startsWith('-')) return false;
  return areNumericallyDistinct(candRat, trueRat);
}

function formatScaledDecimal(
  neg: boolean,
  scaled: bigint,
  dp: number,
  options: { readonly satSpr: boolean; readonly preferLeadingZero: boolean },
): string[] {
  const scale = 10n ** BigInt(dp);
  const intPart = scaled / scale;
  const fracRaw = (scaled % scale).toString().padStart(dp, '0');
  const fracTrimmed = fracRaw.replace(/0+$/, '');
  const prefix = neg && scaled > 0n ? '-' : '';
  const forms: string[] = [];
  if (!fracTrimmed) {
    forms.push(`${prefix}${intPart}`);
    return forms;
  }
  const withZero = `${prefix}${intPart}.${fracTrimmed}`;
  const withoutZero = intPart === 0n ? `${prefix}.${fracTrimmed}` : null;
  if (options.preferLeadingZero) {
    forms.push(withZero);
    if (withoutZero && (!options.satSpr || !validSatResponse(withZero))) forms.push(withoutZero);
  } else {
    if (withoutZero) forms.push(withoutZero);
    forms.push(withZero);
  }
  return forms;
}

/** Format-preserving deterministic fallback when no valid model distractor is available. */
export function generateFallbackNumericWrongValues(
  trueValue: string,
  options: { readonly satSpr: boolean },
): string[] {
  const raw = trueValue.trim();
  const trueRat = parseNumericRational(raw);
  if (!trueRat) return [];

  const results: string[] = [];
  const seenKeys = new Set<string>([rationalKey(trueRat)]);
  const push = (candidate: string) => {
    if (!isValidSimulatedNumeric(candidate, raw, options)) return;
    const parsed = parseNumericRational(candidate);
    if (!parsed) return;
    const key = rationalKey(parsed);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    results.push(candidate);
  };

  // Case 1: Fraction (p/q)
  if (/^[+-]?\d+\/\d+$/.test(raw) && trueRat.den > 1n) {
    const neg = trueRat.num < 0n;
    const num = absBigInt(trueRat.num);
    const den = trueRat.den;
    const inUnit = !neg && num < den;
    const pairs: [bigint, bigint][] = [
      [num + 1n, den],
      [num - 1n, den],
      [num, den + 1n],
      [num, den - 1n],
      [num + 1n, den + 1n],
      [num, den + 2n],
      [num + 2n, den],
      [num - 2n, den],
      [2n * num + 1n, 2n * den],
      [2n * num - 1n, 2n * den],
    ];
    if (!inUnit && num > den) {
      pairs.push([den, num]);
    }
    for (const [p, q] of pairs) {
      if (p <= 0n || q <= 1n) continue;
      const reduced = reduceRational(neg ? -p : p, q);
      if (reduced.den === 1n) continue;
      if (inUnit && (reduced.num <= 0n || reduced.num >= reduced.den)) continue;
      if (!inUnit && neg && reduced.num >= 0n) continue;
      if (!inUnit && !neg && reduced.num <= 0n) continue;
      push(`${reduced.num}/${reduced.den}`);
    }
    return results;
  }

  // Case 2: Decimal (d.d or .d)
  const decMatch = /^([+-]?)(?:(\d+)\.(\d+)|\.(\d+))$/.exec(raw);
  if (decMatch && trueRat.den > 1n) {
    const neg = decMatch[1] === '-';
    const intStr = decMatch[2] ?? '0';
    const fracStr = decMatch[3] ?? decMatch[4] ?? '';
    const dp = fracStr.length;
    const scale = 10n ** BigInt(dp);
    const scaled = BigInt(intStr) * scale + BigInt(fracStr);
    const preferLeadingZero = decMatch[2] !== undefined;
    const inUnit = !neg && scaled > 0n && scaled < scale;

    const deltas: bigint[] = [];
    if (inUnit) {
      if (dp === 1) {
        deltas.push(1n, -1n, 2n, -2n, 3n, -3n);
      } else {
        const tenth = scale / 10n;
        const twentieth = scale / 20n;
        const hundredth = dp >= 2 ? scale / 100n : 1n;
        for (const step of [tenth, twentieth, tenth + twentieth, hundredth * 2n, hundredth]) {
          if (step > 0n) deltas.push(step, -step);
        }
        // Ensure ultra-small probabilities like 0.005 still find safe shifts inside (0, 1).
        const minDistinct = dp >= 3 ? 2n * 10n ** BigInt(dp - 3) : 1n;
        deltas.push(minDistinct * 5n, -minDistinct * 5n, minDistinct * 2n, -minDistinct * 2n, minDistinct, -minDistinct);
      }
      for (const delta of deltas) {
        const next = scaled + delta;
        if (next <= 0n || next >= scale) continue;
        for (const form of formatScaledDecimal(false, next, dp, { satSpr: options.satSpr, preferLeadingZero })) {
          push(form);
        }
      }
    } else {
      const unit = dp >= 3 ? 2n * 10n ** BigInt(dp - 3) : 1n;
      const tenth = scale >= 10n ? scale / 10n : 1n;
      const steps = [scale, tenth, tenth * 2n, unit * 2n, unit];
      for (const step of steps) {
        for (const delta of [step, -step]) {
          const next = scaled + delta;
          if (next <= 0n) continue;
          for (const form of formatScaledDecimal(neg, next, dp, { satSpr: options.satSpr, preferLeadingZero })) {
            push(form);
          }
        }
      }
    }
    return results;
  }

  // Case 3: Integer (or integer-valued decimal/fraction like 4.0 or 8/2)
  const val = trueRat.num;
  if (val === 0n) {
    for (const cand of ['1', '2', '3']) push(cand);
    return results;
  }
  const neg = val < 0n;
  const abs = absBigInt(val);
  const offsets: bigint[] =
    abs <= 5n
      ? [1n, -1n, 2n, 3n]
      : abs <= 20n
        ? [1n, -1n, 2n, -2n, 3n, -3n]
        : abs <= 100n
          ? [2n, -2n, 1n, -1n, 5n, -5n, 10n, -10n]
          : [abs / 10n, -(abs / 10n), 10n, -10n, 2n, -2n, 1n, -1n];
  for (const delta of offsets) {
    if (delta === 0n) continue;
    const nextAbs = abs + delta;
    if (nextAbs <= 0n) continue;
    push(`${neg ? '-' : ''}${nextAbs}`);
  }
  return results;
}

/** Plan B numeric simulation: verified guard -> model plausible distractors -> multi-answer guard -> Plan A fallback. */
export function selectSimulatedNumericValue(input: NumericSimulationInput): NumericSimulationResult {
  if (!input.verified) {
    return { applied: false, deferrable: false, reason: '原答案尚未通过核验，不自动替换数值。' };
  }
  const truth = input.trueValue?.trim() ?? '';
  if (!truth || !parseNumericRational(truth)) {
    return { applied: false, deferrable: false, reason: '当前填空答案非标准数值格式，不支持安全替换。' };
  }

  const pickIndex = Math.abs(Math.trunc(input.selectorHash));
  const options = { satSpr: input.satSpr };

  if (input.plausibleWrongValues?.length) {
    const valid: string[] = [];
    const seen = new Set<string>();
    for (const rawCandidate of input.plausibleWrongValues) {
      const candidate = rawCandidate.trim();
      if (!isValidSimulatedNumeric(candidate, truth, options)) continue;
      const parsed = parseNumericRational(candidate);
      if (!parsed) continue;
      const key = rationalKey(parsed);
      if (seen.has(key)) continue;
      seen.add(key);
      valid.push(candidate);
    }
    if (valid.length > 0) {
      return { applied: true, value: valid[pickIndex % valid.length]!, source: 'model' };
    }
  }

  if (input.hasMultipleValidAnswers) {
    return {
      applied: false,
      deferrable: true,
      reason: '本题允许多个合法数值且缺少可靠界外错值，不自动替换。',
    };
  }

  const fallback = generateFallbackNumericWrongValues(truth, options);
  if (fallback.length > 0) {
    return { applied: true, value: fallback[pickIndex % fallback.length]!, source: 'fallback' };
  }
  return { applied: false, deferrable: false, reason: '当前数值无法生成合规的模拟错值。' };
}

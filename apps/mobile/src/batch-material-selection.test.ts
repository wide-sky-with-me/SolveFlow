import { expect, it } from 'vitest';
import type { MaterialTarget } from './batch-material-selection.js';
import { applyTargetsToAllPhotos, extractPrintedQuestionNumber, selectMaterialRange } from './batch-material-helpers.js';

const targets: MaterialTarget[] = [
  { id: 's1', position: 1, text: '1. Find x' },
  { id: 's2', position: 2, text: '3. Solve for y' },
  { id: 's3', position: 3, text: '第11题 下列叙述正确的是' },
  { id: 's4', position: 4, text: 'Q12 What is the main idea?' },
  { id: 's5', position: 5, text: 'No leading number here' },
];

it('selects inclusive target ranges in forward or reverse tap order while preserving existing picks', () => {
  expect(selectMaterialRange(targets, ['s1'], 's2', 's4')).toEqual(['s1', 's2', 's3', 's4']);
  expect(selectMaterialRange(targets, [], 's4', 's2')).toEqual(['s2', 's3', 's4']);
  expect(selectMaterialRange(targets, ['s1'], 'missing', 's3')).toEqual(['s1']);
});

it('extracts printed question numbers from common English and Chinese prefixes', () => {
  expect(extractPrintedQuestionNumber(targets[0]!.text)).toBe('1');
  expect(extractPrintedQuestionNumber(targets[1]!.text)).toBe('3');
  expect(extractPrintedQuestionNumber(targets[2]!.text)).toBe('11');
  expect(extractPrintedQuestionNumber(targets[3]!.text)).toBe('12');
  expect(extractPrintedQuestionNumber(targets[4]!.text)).toBeNull();
});

it('copies one target set cleanly across all supplement photos', () => {
  const result = applyTargetsToAllPhotos([10, 11, 12], ['s2', 's3']);
  expect(result).toEqual({ 10: ['s2', 's3'], 11: ['s2', 's3'], 12: ['s2', 's3'] });
  result[10]!.push('s4');
  expect(result[11]).toEqual(['s2', 's3']);
});

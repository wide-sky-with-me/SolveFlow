import type { MaterialTarget } from './batch-material-selection';

/** Select the contiguous inclusive range between two target IDs (touch-friendly 2-tap range). */
export function selectMaterialRange(targets: readonly MaterialTarget[], selected: readonly string[], anchorId: string, endId: string): string[] {
  const start = targets.findIndex(item => item.id === anchorId);
  const end = targets.findIndex(item => item.id === endId);
  if (start < 0 || end < 0) return [...selected];
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const next = new Set(selected);
  for (let i = lo; i <= hi; i++) next.add(targets[i]!.id);
  return targets.filter(item => next.has(item.id)).map(item => item.id);
}

/** Extract a leading printed question number when OCR text carries one. */
export function extractPrintedQuestionNumber(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = /^(?:第\s*(\d{1,3})\s*题|[Qq#]\s*(\d{1,3})\b|(\d{1,3})\s*[.、)）])/.exec(trimmed);
  const num = match?.[1] ?? match?.[2] ?? match?.[3];
  return num && Number(num) > 0 ? String(Number(num)) : null;
}

/** Copy one supplement photo's target IDs to every photo in the workbench (group-to-many). */
export function applyTargetsToAllPhotos(photoIds: readonly number[], targetIds: readonly string[]): Record<number, string[]> {
  const next: Record<number, string[]> = {};
  for (const id of photoIds) next[id] = [...targetIds];
  return next;
}

export function staticEncoding(header) {
  const accepted = new Map();
  for (const entry of String(header ?? '').toLowerCase().split(',')) {
    const match = entry.trim().match(/^([a-z*]+)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/);
    if (match) accepted.set(match[1], match[2] === undefined ? 1 : Number(match[2]));
  }
  const selected = ['br', 'gzip'].map(name => ({ name, quality: accepted.get(name) ?? accepted.get('*') ?? 0 }))
    .filter(option => option.quality > 0).sort((a, b) => b.quality - a.quality)[0];
  return selected && (accepted.get('identity') ?? 0) <= selected.quality ? selected.name : undefined;
}

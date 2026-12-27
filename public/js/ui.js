/* Small display helpers shared by the room and the stage. */

const PALETTE = [
  '#FF7A4D',
  '#C7F56B',
  '#8E8BFF',
  '#FFB84D',
  '#5CD6C0',
  '#FF7EB6',
  '#6FB7FF',
  '#E2D25B',
];

export function colorForName(name) {
  let hash = 0;
  for (const char of String(name || '')) {
    hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length];
}

export function initialsFor(name) {
  const words = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

export function hexToRgba(hex, alpha) {
  const value = /^#[0-9a-fA-F]{6}$/.test(String(hex))
    ? String(hex).slice(1)
    : 'FF7A4D';
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

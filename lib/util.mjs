// 小工具
export function slug(input, now = new Date()) {
  const s = String(input || '').trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (s) return s;
  const p = (n) => String(n).padStart(2, '0');
  return `${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}
export const basename = (p) => String(p || '').replace(/\/+$/, '').split('/').pop();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

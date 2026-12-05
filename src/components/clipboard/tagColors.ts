/**
 * 标签配色：同一个标签在**任何界面**都必须是同一种颜色。
 *
 * TieZ 的标签列表就是「彩色圆点 + 名称 + 计数」，颜色按标签名稳定散列；
 * 剪贴板页的标签徽标、标签管理页的圆点、条目上的 chip 都从这里取色，
 * 否则同一个标签在两处颜色不同（用户一眼就能看出来）。
 *
 * 取色规则（用户 2026-12-05 的要求）：
 * - **不要黑/白/灰**：灰点在一排彩色圆点里像「未启用」，而且和正文色撞。
 * - **优先亮色**：深色主题下要有辨识度，浅色主题下也不能糊成一块。
 * - 库里存过 `color` 时优先用它，但**暗色/灰色会被忽略**并退回散列 ——
 *   TieZ 导入的标签常带灰/黑，直接用就违反了上面两条。
 */

/** 14 色，全部是高饱和中间调：没有灰、没有黑、没有接近白的黄。 */
export const TAG_PALETTE: string[] = [
  "#0A84FF", // 蓝
  "#30D158", // 绿
  "#FF9F0A", // 橙
  "#FF453A", // 红
  "#BF5AF2", // 紫
  "#5AC8FA", // 天蓝
  "#FF375F", // 玫红
  "#00C7BE", // 青绿
  "#FFB340", // 琥珀
  "#7D7AFF", // 靛蓝
  "#66D4CF", // 薄荷
  "#FF6B9A", // 粉
  "#4CD964", // 草绿
  "#AF52DE", // 洋紫
];

/** 名称 → 稳定下标（FNV-1a，只为了「同名同色」，不要求安全）。 */
function hashIndex(name: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % TAG_PALETTE.length;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function hexToHsl(hex: string): Hsl | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const value = parseInt(match[1], 16);
  const r = ((value >> 16) & 0xff) / 255;
  const g = ((value >> 8) & 0xff) / 255;
  const b = (value & 0xff) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return { h: 0, s: 0, l };
  const s = l > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / delta + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / delta + 2) / 6;
  else h = ((r - g) / delta + 4) / 6;
  return { h, s, l };
}

/** 这个颜色算「彩色亮色」吗（灰/黑/近白都不算）。 */
export function isVividColor(hex: string): boolean {
  const hsl = hexToHsl(hex);
  if (!hsl) return false;
  return hsl.s >= 0.35 && hsl.l >= 0.32 && hsl.l <= 0.86;
}

/** 取标签颜色：优先用库里存的 color（够鲜艳才用），否则按名字散列。 */
export function tagColor(name: string, explicit?: string | null): string {
  if (explicit && isVividColor(explicit)) return explicit;
  return TAG_PALETTE[hashIndex(name)];
}

/** chip/圆点的底色（色相不变，透明度拉开层次）。 */
export function tagTint(color: string, alpha = 0.18): string {
  return `${color}${Math.round(alpha * 255)
    .toString(16)
    .padStart(2, "0")}`;
}

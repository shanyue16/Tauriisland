/**
 * 滚轮手势与"页内滚动"共享的判定工具。
 *
 * 背景：展开态通知页是一个内部滚动列表，但**岛根节点**在收到滚轮时会 preventDefault
 * 并翻页，导致列表永远滚不动、滚一下就直接切到别的页。
 *
 * 解法是让"翻页"与"页内滚动"不互相抢：滚轮事件里如果内容还能滚，就把这次滚轮交给
 * 内容（不翻页、不 preventDefault）；只有内容已经滚到头了，才当作翻页手势。
 *
 * ⚠️ 性能注意：`window.getComputedStyle()` 会强制样式重算，而滚轮事件常常和高频
 * 动画（换页过渡 + 主进程窗口逐帧 resize）同时发生，逐事件调用会让换页明显掉帧。
 * 所以这里拆成两步：`findScrollableAncestor()` **每串手势只查一次**（Island 里缓存），
 * 后续事件只用 `canScrollElement()` 读 scrollTop/scrollHeight（廉价的布局读取）。
 */

const SCROLLABLE_OVERFLOW = new Set(["auto", "scroll", "overlay"]);

function isScrollableBox(el: Element): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false;
  // 只有"确实有溢出"的元素才值得去问样式，绝大多数祖先在这一步就被排除了。
  return SCROLLABLE_OVERFLOW.has(window.getComputedStyle(el).overflowY);
}

/**
 * 找到离 `start` 最近、且自身可纵向滚动的祖先（不含 `root` 本身）。
 * 每串滚轮手势调用一次即可，结果由调用方缓存。
 */
export function findScrollableAncestor(
  start: Element | null,
  root: Element | null
): HTMLElement | null {
  let el: Element | null = start;
  while (el && el !== root) {
    if (isScrollableBox(el)) return el as HTMLElement;
    el = el.parentElement;
  }
  return null;
}

/** 该元素当前是否还能朝 deltaY 的方向继续滚动（纯布局读取，不碰样式）。 */
export function canScrollElement(el: HTMLElement, deltaY: number): boolean {
  if (deltaY > 0) return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  return el.scrollTop > 0;
}

/** 判断某个元素（含祖先链）当前是否还能朝 deltaY 方向继续滚动。 */
export function canScrollableAncestorScroll(
  start: Element | null,
  deltaY: number,
  root: Element | null
): boolean {
  const el = findScrollableAncestor(start, root);
  return el ? canScrollElement(el, deltaY) : false;
}

/** 判断滚轮目标是否落在可滚动区域内（不含"是否已滚到头"的判断） */
export function isInsideScrollable(start: Element | null, root: Element | null): boolean {
  return findScrollableAncestor(start, root) !== null;
}

// ⚠️ 别用 isInsideScrollable 做"落在滚动区就 return"的守卫。
// 曾经的 bug：handleWheel 里先问 canScrollableAncestorScroll（内容还能滚？），
// 再问 isInsideScrollable（在滚动区内？）→ 后者让"设置面板滚到顶后继续上滚"
// 永远被拦下，用户无法从 maximal 回展开态。
// 正确做法只有前者：内容能滚才让位，滚到边界就交给状态机。
// 该函数保留供将来的滚动区域判断使用。

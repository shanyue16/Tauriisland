import { useEffect, useRef, useState } from "react";

type Item = { id: string; label: string };

/**
 * 内容区第二行的横向选项栏（第一行是页面名称，见 SettingsPanel）。
 *
 * 选项表不是手写的：直接扫描当前页面里的分区块 —— 显式的 `<Section>`
 * （`[data-settings-section]`）以及历史页面里已经在用的 `<h3>` 小节标题。
 * 因此任何页面把一个 `<div>` 区块换成 `<Section label={…}>` 就自动多一个选项，
 * 不用维护第二份清单。点击滚动到对应分区，滚动时按「最后一个越过顶部的分区」高亮。
 */
export default function SettingsSectionNav({
  scroller,
  pageKey,
}: {
  scroller: HTMLElement | null;
  pageKey: string;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [activeId, setActiveId] = useState("");
  const activeRef = useRef("");
  activeRef.current = activeId;

  useEffect(() => {
    if (!scroller) {
      setItems([]);
      return;
    }
    let cancelled = false;
    let frame = 0;

    const collect = () => {
      frame = 0;
      if (cancelled) return;
      const blocks = Array.from(
        scroller.querySelectorAll<HTMLElement>("h3, [data-settings-section]"),
      );
      const seen = new Set<string>();
      const next: Item[] = [];
      blocks.forEach((el, index) => {
        // 分区块优先用它声明的 label；h3 用可见文本
        const declared = el.dataset.label?.trim() ?? "";
        const label = declared || (el.tagName === "H3" ? (el.textContent ?? "").trim() : "");
        if (!label) return;
        if (!el.id) el.id = `settings-sec-${pageKey}-${index}`;
        if (seen.has(el.id)) return;
        seen.add(el.id);
        // 跳转时给顶部的固定标题栏留出空间
        el.style.scrollMarginTop = "4px";
        next.push({ id: el.id, label });
      });
      setItems(next);
      if (next.length > 0 && !next.some((item) => item.id === activeRef.current)) {
        setActiveId(next[0].id);
      }
    };

    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(collect);
    };

    schedule();
    const mo = new MutationObserver(schedule);
    mo.observe(scroller, { childList: true, subtree: true });

    const onScroll = () => {
      if (cancelled) return;
      const top = scroller.getBoundingClientRect().top + 24;
      let current = "";
      for (const el of Array.from(
        scroller.querySelectorAll<HTMLElement>("h3, [data-settings-section]"),
      )) {
        if (!el.id) continue;
        if (el.getBoundingClientRect().top <= top) current = el.id;
        else break;
      }
      if (current && current !== activeRef.current) setActiveId(current);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });

    return () => {
      cancelled = true;
      if (frame) window.cancelAnimationFrame(frame);
      mo.disconnect();
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [scroller, pageKey]);

  if (items.length < 2) return null;

  return (
    <div
      className="flex items-center gap-1 overflow-x-auto shrink-0"
      style={{ padding: "12px 20px 10px" }}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`settings-nav-tab${activeId === item.id ? " active" : ""}`}
          onClick={() => {
            const el = scroller?.querySelector<HTMLElement>(
              `#${CSS.escape(item.id)}`,
            );
            if (!el) return;
            el.scrollIntoView({ block: "start", behavior: "smooth" });
            setActiveId(item.id);
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

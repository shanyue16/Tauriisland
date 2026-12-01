import { useEffect, useRef, useState } from "react";

type Item = { id: string; label: string };

/**
 * 内容区顶部的横向选项栏。
 *
 * 分区表不是手写的：直接从当前页面的分区标题（h3）生成，因此任何页面加一个
 * 小节标题就自动多一个选项，不用维护第二份清单。点击滚动到对应分区，
 * 滚动时按「最后一个越过顶部的标题」高亮。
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
      const heads = Array.from(scroller.querySelectorAll<HTMLElement>("h3"));
      const seen = new Set<string>();
      const next: Item[] = [];
      heads.forEach((el, index) => {
        const label = (el.textContent ?? "").trim();
        if (!label) return;
        if (!el.id) el.id = `settings-sec-${pageKey}-${index}`;
        if (seen.has(el.id)) return;
        seen.add(el.id);
        // 点标题跳到分区时给吸顶选项栏留出空间
        el.style.scrollMarginTop = "8px";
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
      const top = scroller.getBoundingClientRect().top + 40;
      let current = "";
      for (const item of Array.from(scroller.querySelectorAll<HTMLElement>("h3"))) {
        if (!item.id) continue;
        if (item.getBoundingClientRect().top <= top) current = item.id;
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
      style={{
        padding: "8px 20px 6px",
        borderBottom: "1px solid var(--border, rgba(0,0,0,0.08))",
      }}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={`settings-nav-tab${activeId === item.id ? " active" : ""}`}
          onClick={() => {
            const el = scroller?.querySelector<HTMLElement>(`#${CSS.escape(item.id)}`);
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

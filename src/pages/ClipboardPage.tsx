import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useI18n } from "../languages";
import { useInnerScroll } from "../hooks/useInnerScroll";
import { useSettings } from "../stores/settings";
import {
  CLIPBOARD_PAGE_SIZE,
  clipboardImage,
  clearClipboard,
  copyClipboard,
  deleteClipboard,
  listClipboard,
  listClipboardTags,
  pasteClipboard,
  typeClipboardText,
  setClipboardPinned,
  setClipboardTags,
  showClipboardPreview,
  showClipboardPopupToast,
  showClipboardToast,
  hideClipboardPreview,
  type ClipboardFilter,
  type ClipboardItem,
  type ClipboardKind,
  type ClipboardTag,
} from "../services/clipboard";
import { playClipboardSound } from "../services/audio";
import { recordError } from "../services/appLog";
import SymbolPicker from "../components/clipboard/SymbolPicker";
import TagManager from "../components/clipboard/TagManager";
import { tagColor, tagTint } from "../components/clipboard/tagColors";

/**
 * 剪贴板页 —— 展开态第 5 页（音乐 / 日历 / 日程 / 通知 / 剪贴板）。
 *
 * 交互只有一个主动作：**点一条就粘贴**（TieZ、Win+V 都是这样），所以整行可点；
 * 「复制 / 标签 / 删除」做成 hover 才出现的小按钮，避免误触。
 *
 * 粘贴由 Rust 侧完成：先把焦点还给用户原先在用的窗口，再 SendInput Ctrl+V。
 * 目标窗口若是管理员权限，UIPI 会挡住 —— 那种情况把错误原样显示出来，不假装成功。
 *
 * 顶栏按钮照 TieZ 排布，但去掉「固定」（用户明确不需要），表情换成符号面板：
 * 清空历史 / 标签管理 / 符号 / 设置 / 关闭。
 */

const PAGE_LIMIT = CLIPBOARD_PAGE_SIZE;

const FILTERS: { key: ClipboardFilter; label: string }[] = [
  { key: "all", label: "clipboard.page.filterAll" },
  { key: "text", label: "clipboard.page.filterText" },
  { key: "url", label: "clipboard.page.filterUrl" },
  { key: "code", label: "clipboard.page.filterCode" },
  { key: "rich_text", label: "clipboard.page.filterRichText" },
  { key: "image", label: "clipboard.page.filterImage" },
  { key: "file", label: "clipboard.page.filterFile" },
];


/** 「刚刚 / 5 分钟前 / 3 小时前 / 昨天 / 12-03」——这一页只需要粗粒度。 */
function relativeTime(
  ts: number,
  now: number
): { unit: "justNow" | "min" | "hour" | "yesterday" | "date"; value: number } {
  const diff = Math.max(0, now - ts);
  const minute = 60_000;
  if (diff < minute) return { unit: "justNow", value: 0 };
  if (diff < 60 * minute) return { unit: "min", value: Math.floor(diff / minute) };
  if (diff < 24 * 60 * minute) return { unit: "hour", value: Math.floor(diff / (60 * minute)) };
  if (diff < 48 * 60 * minute) return { unit: "yesterday", value: 0 };
  const date = new Date(ts);
  return { unit: "date", value: date.getMonth() * 100 + date.getDate() };
}

const KIND_STYLE: Record<ClipboardKind, { glyph: string; color: string }> = {
  text: { glyph: "T", color: "#7EA6FF" },
  rich_text: { glyph: "<>", color: "#C08BFF" },
  image: { glyph: "▣", color: "#57C7A0" },
  file: { glyph: "⌸", color: "#E0A33E" },
  code: { glyph: "{ }", color: "#63C6D6" },
};

function ToolbarIcon({ kind }: { kind: "clear" | "tag" | "symbol" | "gear" | "close" }) {
  const common = {
    width: 12,
    height: 12,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  if (kind === "clear") {
    return (
      <svg {...common}>
        <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
      </svg>
    );
  }
  if (kind === "tag") {
    return (
      <svg {...common}>
        <path d="M4 5h9l7 7-7 7-9-9z" />
        <circle cx="8.5" cy="9.5" r="1.1" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (kind === "symbol") {
    // 用户给定图标（符号.svg）：# 与 % 的组合。
    return (
      <svg
        width={12}
        height={12}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <g transform="translate(-0.3,0)">
          <path d="M7.2 7 L6 17" />
          <path d="M10.2 7 L9 17" />
          <path d="M5.6 10.5 H10.9" />
          <path d="M5.2 14 H10.5" />
          <circle cx="15.2" cy="9.8" r="1.9" />
          <circle cx="18.8" cy="14.2" r="1.9" />
          <path d="M20.6 7.4 L13.4 16.6" />
        </g>
      </svg>
    );
  }
  if (kind === "gear") {
    // 用户给定图标（设置.svg）：实心外环 + 8 个圆角轮齿。
    return (
      <svg width={12} height={12} viewBox="0 0 24 24" fill="currentColor">
        <path
          fillRule="evenodd"
          d="M12 5.4a6.6 6.6 0 1 0 0 13.2a6.6 6.6 0 1 0 0-13.2z m0 3.6a3 3 0 1 1 0 6a3 3 0 1 1 0-6z"
        />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(45 12 12)" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(90 12 12)" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(135 12 12)" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(180 12 12)" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(225 12 12)" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(270 12 12)" />
        <rect x="10.7" y="1.5" width="2.6" height="5.2" rx="1.3" transform="rotate(315 12 12)" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export default function ClipboardPage({
  visible,
  onClose,
}: {
  visible?: boolean;
  /** 关闭 = 回到音乐页；由 Island 的页索引控制。 */
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const enabled = useSettings((s) => s.settings.clipboardEnabled);
  const [items, setItems] = useState<ClipboardItem[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ClipboardFilter>("all");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [thumbs, setThumbs] = useState<Record<number, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const [tags, setTags] = useState<ClipboardTag[]>([]);
  const [editing, setEditing] = useState<ClipboardItem | null>(null);
  const [editingTags, setEditingTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [managerOpen, setManagerOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [symbolsOpen, setSymbolsOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  useInnerScroll(listRef, [items.length]);

  // 粘贴后自动删除 / 置顶：Rust 侧改了库，前端要重新拉一页才看得到。
  const autoAfterPaste = useSettings(
    (s) => s.settings.clipboardDeleteAfterPaste || s.settings.clipboardPinAfterPaste
  );
  const autoAfterPasteRef = useRef(autoAfterPaste);
  useEffect(() => {
    autoAfterPasteRef.current = autoAfterPaste;
  }, [autoAfterPaste]);

  // 悬停预览：480ms 才弹，避免鼠标扫过列表时窗口乱闪。
  const hoverTimer = useRef<number | null>(null);
  const cancelPreview = useCallback(() => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    void hideClipboardPreview();
  }, []);
  const schedulePreview = useCallback(
    (item: ClipboardItem, label: string) => {
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = null;
        const meta = `${label} · ${item.sourceApp}`;
        // 图片条目：content 只是附件路径，显示路径没意义 —— 把缩略图放进预览窗。
        if (item.kind === "image") {
          void clipboardImage(item.id).then((image) => {
            if (image) void showClipboardPreview(item.preview || "", meta, image);
          });
          return;
        }
        void showClipboardPreview(item.content, meta);
      }, 480);
    },
    []
  );

  const reload = useCallback(async () => {
    const rows = await listClipboard({
      limit: PAGE_LIMIT,
      query: query.trim() || undefined,
      filter,
    });
    setItems(rows);
  }, [query, filter]);

  const reloadTags = useCallback(async () => {
    setTags(await listClipboardTags());
  }, []);

  // 搜索防抖：每敲一个字都查库没必要，150ms 已经快到无感。
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void listClipboard({
        limit: PAGE_LIMIT,
        query: query.trim() || undefined,
        filter,
      }).then((rows) => {
        if (!cancelled) setItems(rows);
      });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, filter]);

  // 新内容进来就刷新（只在可见时，省得后台一直查库）。
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    void listClipboard({ limit: PAGE_LIMIT, query: query.trim() || undefined, filter }).then(
      (rows) => {
        if (!disposed) setItems(rows);
      }
    );
    void reloadTags();
    const unlisten = listen("clipboard:new", () => {
      void listClipboard({ limit: PAGE_LIMIT, query: query.trim() || undefined, filter }).then(
        (rows) => {
          if (!disposed) setItems(rows);
        }
      );
      void reloadTags();
    });
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
    // query/filter 变化由上面的 effect 负责，这里只关心「切回这一页」
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  // 相对时间每 30s 重算一次即可（这一页不显示秒）。
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // 图片缩略图：只加载屏幕上真的出现的那些。
  useEffect(() => {
    const pending = items.filter((item) => item.kind === "image" && !thumbs[item.id]);
    if (pending.length === 0) return;
    let cancelled = false;
    void Promise.all(
      pending.slice(0, 12).map(async (item) => {
        const data = await clipboardImage(item.id);
        return data ? ([item.id, data] as const) : null;
      })
    ).then((pairs) => {
      if (cancelled) return;
      const next: Record<number, string> = {};
      for (const pair of pairs) if (pair) next[pair[0]] = pair[1];
      if (Object.keys(next).length > 0) setThumbs((prev) => ({ ...prev, ...next }));
    });
    return () => {
      cancelled = true;
    };
  }, [items, thumbs]);

  const handlePaste = async (item: ClipboardItem) => {
    if (busyId !== null) return;
    setBusyId(item.id);
    cancelPreview();
    // 先把预览收干净再粘贴：两个命令都在异步线程池里跑，hide 后到会把提示一起收掉。
    await hideClipboardPreview();
    try {
      await pasteClipboard(item.id);
      setToast(t("clipboard.page.pasted"));
      // 页内粘贴一定贴光标弹：粘贴意味着焦点已经交给目标窗口，岛这时通常已经收起，
      // 岛内的提醒层看不见 —— 用户上一轮的原话就是「在剪贴板页粘贴时没有通知提示」。
      void notifyCopied(t("clipboard.page.pasted"), item, true);
      // 粘贴后自动删除 / 置顶是 Rust 侧的副作用，重新拉一页才看得到结果。
      if (autoAfterPasteRef.current) await reload();
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * 页内 Ctrl+V：粘贴「除置顶外的第一条」。
   *
   * 与设置里的「粘贴后置顶」是一对：那条选项把刚粘过的条目挪到除置顶外的第一行，
   * 于是反复按 Ctrl+V 就是反复粘同一条 —— 用户 2026-12-05 明确要的行为。
   */
  const pasteTopRef = useRef<(event: KeyboardEvent) => void>(() => {});
  pasteTopRef.current = (event: KeyboardEvent) => {
    if (!visible || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
    if (event.key !== "v" && event.key !== "V") return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    const top = items.find((item) => !item.pinned);
    if (!top) return;
    event.preventDefault();
    void handlePaste(top);
  };

  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => pasteTopRef.current(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible]);

  const handleTogglePin = async (item: ClipboardItem) => {    try {
      // 以库里的结果为准：写入失败/条目已不存在时不要假装成功。
      const next = await setClipboardPinned(item.id, !item.pinned);
      setItems((prev) => prev.map((row) => (row.id === item.id ? { ...row, pinned: next } : row)));
      setToast(next ? t("clipboard.page.pinned") : t("clipboard.page.unpinned"));
      // 置顶会改变排序（置顶的排最前），拉一页把顺序也对齐。
      void reload();
    } catch (e) {
      setToast(String(e));
      void reload();
    }
  };

  /**
   * 复制/粘贴完成的浮窗提示：显示**内容**而不只是「已完成」。
   *
   * 走独立小窗（复用预览窗），所以粘贴到别的应用里时也看得见。
   */
  const notifyCopied = async (title: string, item: ClipboardItem, nearCursor = false) => {
    const image = item.kind === "image" ? await clipboardImage(item.id) : null;
    // 提示音与提示窗一起给：眼睛在别的窗口时也听得到（设置 → 剪贴板 →「提示音效」可关）
    playClipboardSound();
    if (nearCursor) {
      // 粘贴把焦点交给了目标窗口，岛这时可能已经收起/被别的窗口盖住，
      // 岛内的提醒层根本看不见 —— 固定贴光标弹。
      await showClipboardPopupToast(title, item.preview || item.content, image);
      return;
    }
    void showClipboardToast(title, item.preview || item.content, image);
  };

  const handleCopy = async (item: ClipboardItem) => {
    try {
      await copyClipboard(item.id);
      setToast(t("clipboard.page.copied"));
      void notifyCopied(t("clipboard.page.copied"), item);
    } catch (e) {
      setToast(String(e));
    }
  };

  const handleDelete = async (item: ClipboardItem) => {
    try {
      await deleteClipboard([item.id]);
      setItems((prev) => prev.filter((row) => row.id !== item.id));
      setToast(t("clipboard.page.deleted"));
    } catch (e) {
      setToast(String(e));
    }
  };

  const openTagEditor = (item: ClipboardItem) => {
    setEditing(item);
    setEditingTags(item.tags);
    setTagDraft("");
  };

  const toggleTag = (name: string) => {
    setEditingTags((prev) =>
      prev.includes(name) ? prev.filter((tag) => tag !== name) : [...prev, name]
    );
  };

  const commitTagEditor = async () => {
    if (!editing) return;
    // 输入框里没回车就直接点保存时，把草稿也算进去（否则会「保存成功但等于没加」）。
    const draft = tagDraft.trim();
    const wanted = draft && !editingTags.includes(draft) ? [...editingTags, draft] : editingTags;
    try {
      await setClipboardTags(editing.id, wanted);
      // 回读一次：只有库里真的有这些标签才算成功，避免「提示成功但没落库」。
      const fresh = await listClipboard({ limit: CLIPBOARD_PAGE_SIZE, offset: 0, query: "" });
      const persisted = fresh.find((row) => row.id === editing.id);
      if (!persisted) {
        throw new Error(t("clipboard.page.tagFailed"));
      }
      setItems((prev) =>
        prev.map((row) => (row.id === editing.id ? { ...row, tags: persisted.tags } : row))
      );
      setEditing(null);
      setTagDraft("");
      setToast(t("clipboard.page.tagApplied"));
      void reloadTags();
    } catch (e) {
      setToast(String(e instanceof Error ? e.message : e));
    }
  };

  const handleClear = async () => {
    try {
      await clearClipboard();
      setClearOpen(false);
      setToast(t("clipboard.page.cleared"));
      void reload();
    } catch (e) {
      setClearOpen(false);
      setToast(String(e));
    }
  };

  const handleSymbol = async (symbol: string): Promise<boolean> => {
    try {
      // 用户要求：点符号**直接打进输入框**，不要走剪贴板。
      // 走 SendInput 的 UNICODE 通道：不覆盖用户的剪贴板，桌面输入法也能收到。
      await typeClipboardText(symbol);
      setToast(t("clipboard.page.symbolPasted"));
      void showClipboardToast(t("clipboard.page.symbolPasted"), symbol);
      return true;
    } catch (e) {
      setToast(String(e));
      return false;
    }
  };

  const openSettings = () => {
    // 直接落到「剪贴板」页，而不是设置首页。
    void invoke("open_settings_window", { tab: "clipboard" }).catch((e) => {
      recordError("clipboard:open_settings_window", e);
      setToast(String(e));
    });
  };

  const editingKnown = useMemo(() => {
    const known = tags.map((tag) => tag.name);
    for (const tag of editingTags) if (!known.includes(tag)) known.push(tag);
    return known;
  }, [tags, editingTags]);

  const toolbarButton = (kind: "clear" | "tag" | "symbol" | "gear" | "close", onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      title={
        kind === "clear"
          ? t("clipboard.page.clearHistory")
          : kind === "tag"
            ? t("clipboard.page.tagManage")
            : kind === "symbol"
              ? t("clipboard.page.symbols")
              : kind === "gear"
                ? t("clipboard.page.settings")
                : t("clipboard.page.close")
      }
      className="flex items-center justify-center cursor-pointer shrink-0"
      style={{
        width: 20,
        height: 20,
        borderRadius: 999,
        border: "1px solid var(--island-border)",
        background: "transparent",
        color: "var(--island-text-muted)",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--surface-2)";
        e.currentTarget.style.color = "var(--island-text)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
        e.currentTarget.style.color = "var(--island-text-muted)";
      }}
    >
      <ToolbarIcon kind={kind} />
    </button>
  );

  return (
    <div className="w-full h-full flex flex-col relative" style={{ color: "var(--island-text)" }}>
      <div className="flex items-center shrink-0" style={{ padding: "8px 10px 4px", gap: 4 }}>
        <span
          className="text-[10px] tabular-nums shrink-0"
          style={{ color: "var(--island-text-muted)", letterSpacing: 0.3 }}
        >
          {t("clipboard.page.title")}
          <span style={{ opacity: 0.55, marginLeft: 5 }}>{items.length}</span>
        </span>
        <div style={{ flex: 1 }} />
        {toolbarButton("clear", () => setClearOpen(true))}
        {toolbarButton("tag", () => setManagerOpen(true))}
        {toolbarButton("symbol", () => setSymbolsOpen((v) => !v))}
        {toolbarButton("gear", openSettings)}
        {toolbarButton("close", () => onClose?.())}
      </div>

      <div style={{ padding: "0 10px 4px" }}>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("clipboard.page.search")}
          className="text-[10px] outline-none w-full"
          style={{
            height: 22,
            padding: "0 8px",
            borderRadius: 6,
            border: "1px solid var(--island-border)",
            background: "var(--surface-2)",
            color: "var(--island-text)",
          }}
        />
      </div>

      <div
        className="flex shrink-0 items-center"
        style={{ padding: "0 10px 4px", gap: 4, overflowX: "auto", scrollbarWidth: "none" }}
      >
        {FILTERS.map((entry) => {
          const active = filter === entry.key;
          return (
            <button
              key={entry.key}
              type="button"
              onClick={() => setFilter(entry.key)}
              className="cursor-pointer shrink-0"
              style={{
                fontSize: 8.5,
                lineHeight: 1,
                padding: "3px 6px",
                borderRadius: 5,
                border: "1px solid transparent",
                background: active ? "var(--surface-2)" : "transparent",
                color: active ? "var(--island-text)" : "var(--island-text-muted)",
                fontWeight: active ? 600 : 400,
              }}
            >
              {t(entry.label)}
            </button>
          );
        })}
      </div>

      <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto" style={{ padding: "2px 8px 8px" }}>
        {!enabled ? (
          <div className="h-full flex flex-col items-center justify-center text-center" style={{ gap: 4 }}>
            <span className="text-[11px]" style={{ color: "var(--island-text-muted)" }}>
              {t("clipboard.page.disabled")}
            </span>
            <span className="text-[9px]" style={{ color: "var(--island-text-muted)", opacity: 0.65 }}>
              {t("clipboard.page.disabledHint")}
            </span>
          </div>
        ) : items.length === 0 ? (
          <div className="h-full flex items-center justify-center">
            <span className="text-[10px]" style={{ color: "var(--island-text-muted)", opacity: 0.7 }}>
              {query.trim() || filter !== "all" ? t("clipboard.page.noMatch") : t("clipboard.page.empty")}
            </span>
          </div>
        ) : (
          items.map((item) => {
            const kind = KIND_STYLE[item.kind] ?? KIND_STYLE.text;
            const rel = relativeTime(item.timestamp, now);
            const label =
              rel.unit === "justNow"
                ? t("clipboard.page.justNow")
                : rel.unit === "yesterday"
                  ? t("clipboard.page.yesterday")
                  : rel.unit === "date"
                    ? `${Math.floor(rel.value / 100) + 1}-${String(rel.value % 100).padStart(2, "0")}`
                    : rel.unit === "hour"
                      ? t("clipboard.page.hoursAgo", { n: rel.value })
                      : t("clipboard.page.minutesAgo", { n: rel.value });
            const thumb = thumbs[item.id];
            return (
              <div
                key={item.id}
                role="button"
                tabIndex={0}
                onClick={() => void handlePaste(item)}
                onContextMenu={(e) => {
                  // 右键 = 带格式粘贴（HTML 一起进剪贴板）。图片/文件没有格式之分，走普通粘贴。
                  if (item.kind !== "rich_text" && item.kind !== "text" && item.kind !== "code") {
                    return;
                  }
                  e.preventDefault();
                  if (busyId !== null) return;
                  cancelPreview();
                  void hideClipboardPreview();
                  setBusyId(item.id);
                  void pasteClipboard(item.id, true)
                    .then(() => {
                      setToast(t("clipboard.page.pastedRich"));
                      void notifyCopied(t("clipboard.page.pastedRich"), item, true);
                    })
                    .catch((err) => setToast(String(err)))
                    .finally(() => {
                      setBusyId(null);
                      if (autoAfterPasteRef.current) void reload();
                    });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handlePaste(item);
                }}
                className="group flex items-center cursor-pointer"
                style={{
                  gap: 8,
                  padding: "5px 6px",
                  borderRadius: 6,
                  opacity: busyId !== null && busyId !== item.id ? 0.5 : 1,
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--surface-2)";
                  schedulePreview(item, label);
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  cancelPreview();
                }}
              >
                {thumb ? (
                  <img
                    src={thumb}
                    alt=""
                    style={{ width: 22, height: 22, borderRadius: 4, objectFit: "cover", flexShrink: 0 }}
                  />
                ) : (
                  <span
                    className="flex items-center justify-center shrink-0 tabular-nums"
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 4,
                      fontSize: item.kind === "rich_text" || item.kind === "code" ? 7.5 : 9.5,
                      fontWeight: 600,
                      color: kind.color,
                      background: "var(--surface-2)",
                    }}
                  >
                    {kind.glyph}
                  </span>
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5" style={{ minWidth: 0 }}>
                    {item.pinned && (
                      <span
                        className="shrink-0 flex items-center"
                        style={{
                          gap: 2,
                          padding: "0 4px 0 3px",
                          borderRadius: 999,
                          background: "rgba(10,132,255,0.18)",
                          color: "#0A84FF",
                          fontSize: 8,
                          fontWeight: 600,
                          lineHeight: "12px",
                        }}
                      >
                        <svg width="7" height="7" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                          <path d="M9.6 1.3 8.9 2l.7.7-2.5 2.5-1.9-.4-1 1 3.3 3.3-2.9 3.6.7.7 3.6-2.9 3.3 3.3 1-1-.4-1.9 2.5-2.5.7.7.7-.7-4.1-4.1z" />
                        </svg>
                        {t("clipboard.page.pinBadge")}
                      </span>
                    )}
                    <span
                      className="text-[10.5px]"
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {item.preview || item.content}
                    </span>
                  </div>
                  <div
                    className="flex items-center text-[8.5px]"
                    style={{ color: "var(--island-text-muted)", opacity: 0.75, gap: 4, minWidth: 0 }}
                  >
                    <span
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {[item.sourceApp, label].filter(Boolean).join(" · ")}
                    </span>
                    {item.tags.slice(0, 3).map((tag) => {
                      const color = tagColor(tag);
                      return (
                        <span
                          key={tag}
                          style={{
                            padding: "0 4px",
                            borderRadius: 999,
                            background: tagTint(color, 0.2),
                            color,
                            fontSize: 8,
                            fontWeight: 600,
                            flexShrink: 0,
                          }}
                        >
                          {tag}
                        </span>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center shrink-0 opacity-0 group-hover:opacity-100" style={{ gap: 3 }}>
                  <RowButton
                    label={t("clipboard.page.pin")}
                    active={item.pinned}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleTogglePin(item);
                    }}
                  />
                  <RowButton label={t("clipboard.page.copy")} onClick={(e) => { e.stopPropagation(); void handleCopy(item); }} />
                  <RowButton
                    label={t("clipboard.page.tags")}
                    title={t("clipboard.page.moreTagHint")}
                    onClick={(e) => {
                      e.stopPropagation();
                      openTagEditor(item);
                    }}
                  />
                  <RowButton
                    danger
                    label={t("clipboard.page.delete")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDelete(item);
                    }}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>

      {toast && (
        <div
          className="absolute left-1/2 pointer-events-none flex items-center clipboard-toast"
          style={{
            bottom: 10,
            transform: "translateX(-50%)",
            gap: 6,
            maxWidth: "88%",
            padding: "5px 12px 5px 10px",
            borderRadius: 999,
            background:
              "color-mix(in srgb, var(--popover-bg, #1e2026) 82%, var(--island-text, #fff) 18%)",
            border: "1px solid color-mix(in srgb, var(--island-border, rgba(255,255,255,0.12)) 70%, transparent)",
            color: "var(--island-text)",
            boxShadow: "0 8px 22px rgba(0,0,0,0.28), 0 1px 0 rgba(255,255,255,0.06) inset",
            backdropFilter: "blur(12px) saturate(140%)",
            zIndex: 30,
            animation: "clipboardToastIn 180ms cubic-bezier(0.2, 0.9, 0.2, 1)",
          }}
        >
          <span
            className="shrink-0 flex items-center justify-center"
            style={{
              width: 13,
              height: 13,
              borderRadius: 999,
              background: "var(--accent, #0A84FF)",
              color: "#fff",
            }}
          >
            <svg width={8} height={8} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3.4} strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 12.5l5.2 5.2L20 6.6" />
            </svg>
          </span>
          <span
            className="text-[10px] font-medium"
            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {toast}
          </span>
        </div>
      )}

      {/* 符号面板：整窗（分组更多、格子更大），点一个写进剪贴板但不关面板 */}
      {symbolsOpen && (
        <SymbolPicker onClose={() => setSymbolsOpen(false)} onPick={handleSymbol} />
      )}

      {clearOpen && (
        <Popup title={t("clipboard.page.clearTitle")} onClose={() => setClearOpen(false)} width={260}>
          <div className="text-[10px]" style={{ color: "var(--island-text-muted)", lineHeight: 1.5 }}>
            {t("clipboard.page.clearBody")}
          </div>
          <div className="flex justify-end" style={{ gap: 6, marginTop: 10 }}>
            <PopupButton label={t("clipboard.page.cancel")} onClick={() => setClearOpen(false)} />
            <PopupButton
              label={t("clipboard.page.clearConfirm")}
              primary="danger"
              onClick={() => void handleClear()}
            />
          </div>
        </Popup>
      )}

      {editing && (
        <Popup title={`${t("clipboard.page.tags")} · ${editing.preview.slice(0, 18)}`} onClose={() => setEditing(null)} width={270}>
          <div className="flex flex-wrap" style={{ gap: 4 }}>
            {editingKnown.length === 0 && (
              <span className="text-[9.5px]" style={{ color: "var(--island-text-muted)" }}>
                {t("clipboard.page.tagsEmpty")}
              </span>
            )}
            {editingKnown.map((name) => {
              const active = editingTags.includes(name);
              return (
                <button
                  key={name}
                  type="button"
                  onClick={() => toggleTag(name)}
                  className="cursor-pointer"
                  style={{
                    fontSize: 9,
                    padding: "2px 6px",
                    borderRadius: 999,
                    border: `1px solid ${active ? "var(--accent, #0A84FF)" : "var(--island-border)"}`,
                    background: active ? "color-mix(in srgb, var(--accent, #0A84FF) 18%, transparent)" : "transparent",
                    color: active ? "var(--island-text)" : "var(--island-text-muted)",
                  }}
                >
                  {name}
                </button>
              );
            })}
          </div>
          <div className="flex items-center" style={{ gap: 6, marginTop: 10 }}>
            <input
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const name = tagDraft.trim();
                  if (name) toggleTag(name);
                  setTagDraft("");
                }
              }}
              placeholder={t("clipboard.page.tagAdd")}
              className="flex-1 text-[10px] outline-none"
              style={fieldStyle}
            />
            <PopupButton
              label={t("clipboard.page.tagSave")}
              primary
              onClick={() => void commitTagEditor()}
            />
          </div>
        </Popup>
      )}

      {/* 标签管理：整窗（左标签清单 / 右条目列表，支持两种视图与批量删除） */}
      {managerOpen && <TagManager onClose={() => setManagerOpen(false)} notify={setToast} />}
    </div>
  );
}

const fieldStyle: React.CSSProperties = {
  height: 22,
  padding: "0 7px",
  borderRadius: 5,
  border: "1px solid var(--island-border)",
  background: "var(--surface-2)",
  color: "var(--island-text)",
};

function RowButton({
  label,
  title,
  danger,
  active,
  onClick,
}: {
  label: string;
  title?: string;
  danger?: boolean;
  /** 置顶这类「有状态」的按钮：开着时高亮。 */
  active?: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const color = danger
    ? "var(--danger, #D24545)"
    : active
      ? "var(--accent, #0A84FF)"
      : "var(--island-text-muted)";
  return (
    <button
      type="button"
      title={title ?? label}
      onClick={onClick}
      className="cursor-pointer shrink-0"
      style={{
        background: active ? "var(--surface-2)" : "transparent",
        border: `1px solid ${active ? "var(--accent, #0A84FF)" : "var(--island-border)"}`,
        color,
        borderRadius: 4,
        fontSize: 8.5,
        padding: "1px 5px",
      }}
    >
      {label}
    </button>
  );
}

function PopupButton({
  label,
  onClick,
  primary,
}: {
  label: string;
  onClick: () => void;
  primary?: boolean | "danger";
}) {
  const background =
    primary === "danger" ? "var(--danger, #D24545)" : primary ? "var(--accent, #0A84FF)" : "var(--surface-2)";
  return (
    <button
      type="button"
      onClick={onClick}
      className="cursor-pointer shrink-0"
      style={{
        height: 22,
        padding: "0 9px",
        borderRadius: 5,
        border: "1px solid var(--island-border)",
        background,
        color: primary ? "#fff" : "var(--island-text)",
        fontSize: 9.5,
        fontWeight: primary ? 600 : 400,
      }}
    >
      {label}
    </button>
  );
}

function Popup({
  title,
  children,
  onClose,
  width,
}: {
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  width: number;
}) {
  return (
    <div
      className="absolute inset-0 flex items-center justify-center"
      style={{ zIndex: 40, background: "rgba(0,0,0,0.35)", backdropFilter: "blur(2px)" }}
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width,
          maxWidth: "calc(100% - 16px)",
          maxHeight: "calc(100% - 12px)",
          overflowY: "auto",
          padding: 12,
          borderRadius: 10,
          background: "var(--popover-bg)",
          border: "1px solid var(--island-border)",
          boxShadow: "var(--popover-shadow)",
        }}
      >
        <div className="flex items-center" style={{ gap: 8, marginBottom: 8 }}>
          <span
            className="text-[10.5px] flex-1"
            style={{
              fontWeight: 600,
              color: "var(--island-text)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {title}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer"
            style={{
              width: 16,
              height: 16,
              border: "none",
              background: "transparent",
              color: "var(--island-text-muted)",
              fontSize: 11,
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

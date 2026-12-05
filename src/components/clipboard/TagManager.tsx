import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../languages";
import { useInnerScroll } from "../../hooks/useInnerScroll";
import {
  CLIPBOARD_PAGE_SIZE,
  createClipboardEntry,
  createClipboardTag,
  copyClipboard,
  deleteClipboard,
  deleteClipboardTag,
  listClipboard,
  listClipboardTags,
  pasteClipboard,
  renameClipboardTag,
  updateClipboardEntry,
  type ClipboardItem,
  type ClipboardKind,
  type ClipboardTag,
} from "../../services/clipboard";
import { tagColor as tagColorOf } from "./tagColors";

/**
 * 标签管理（整窗）。
 *
 * 布局照 TieZ 的标签页：左边标签清单（带颜色点与条数，可改名/删除），右边是
 * 选中标签下的条目，支持「列表 / 卡片」两种视图与批量选择删除，右下角「+」
 * 新增一条手工条目。
 *
 * 为什么单独占满整窗：这一页要同时放下列表 + 卡片 + 多选工具条，塞进 290px 的
 * 小弹层里什么都看不清（上一版就是这么用的，用户实测后要求改）。
 */

const KIND_GLYPH: Record<ClipboardKind, string> = {
  text: "T",
  code: "{ }",
  rich_text: "<>",
  image: "▣",
  file: "⌸",
};

/** 只有「文本类」条目能改写正文；图片/文件/富文本与 TieZ 一致，导入后仍只读。 */
function isEditable(kind: ClipboardKind): boolean {
  return kind === "text" || kind === "code";
}

/** 标签颜色：与剪贴板页共用同一套散列，保证「同名同色」。 */
function tagColor(tag: { name: string; color: string | null }): string {
  return tagColorOf(tag.name, tag.color);
}

function dateLabel(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export default function TagManager({
  onClose,
  notify,
}: {
  onClose: () => void;
  /** 复用父页的 toast（粘贴/复制的错误也走这里）。 */
  notify: (message: string) => void;
}) {
  const { t } = useI18n();
  const [tags, setTags] = useState<ClipboardTag[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [newTag, setNewTag] = useState("");
  const [renaming, setRenaming] = useState<{ from: string; to: string } | null>(null);
  const [entries, setEntries] = useState<ClipboardItem[]>([]);
  const [view, setView] = useState<"list" | "card">("card");
  const [selectMode, setSelectMode] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [addOpen, setAddOpen] = useState(false);
  const [addText, setAddText] = useState("");
  const [addTags, setAddTags] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ id: number; text: string; tags: string[] } | null>(null);
  const [addError, setAddError] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  useInnerScroll(listRef, [entries.length, view]);

  const reloadTags = useCallback(async () => {
    const rows = await listClipboardTags();
    setTags(rows);
    return rows;
  }, []);

  const reloadEntries = useCallback(async () => {
    const rows = await listClipboard({
      limit: CLIPBOARD_PAGE_SIZE,
      query: query.trim() || undefined,
      tags: selected ? [selected] : undefined,
    });
    setEntries(rows);
  }, [query, selected]);

  useEffect(() => {
    void reloadTags().then((rows) => {
      // 默认选中第一个有内容的标签，省得用户进来先点一下
      setSelected((prev) => prev ?? rows.find((row) => row.count > 0)?.name ?? null);
    });
  }, [reloadTags]);

  useEffect(() => {
    const timer = window.setTimeout(() => void reloadEntries(), 150);
    return () => window.clearTimeout(timer);
  }, [reloadEntries]);

  // 切标签时清掉上一组的勾选，避免「删了看不见的条目」
  useEffect(() => {
    setPicked(new Set());
  }, [selected, query]);

  const selectedTag = useMemo(() => tags.find((tag) => tag.name === selected) ?? null, [tags, selected]);

  const commitRename = async () => {
    if (!renaming) return;
    const to = renaming.to.trim();
    if (!to || to === renaming.from) {
      setRenaming(null);
      return;
    }
    const rows = await renameClipboardTag(renaming.from, to);
    setTags(rows);
    setSelected((prev) => (prev === renaming.from ? to : prev));
    setRenaming(null);
    notify(t("clipboard.tags.renamed"));
  };

  const createTag = async () => {
    const name = newTag.trim();
    if (!name) return;
    setTags(await createClipboardTag(name));
    setNewTag("");
    setSelected(name);
  };

  const removeTag = async (name: string) => {
    setTags(await deleteClipboardTag(name));
    setSelected((prev) => (prev === name ? null : prev));
    void reloadEntries();
    notify(t("clipboard.tags.deleted"));
  };

  const togglePick = (id: number) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const removePicked = async () => {
    if (picked.size === 0) return;
    await deleteClipboard([...picked]);
    setPicked(new Set());
    setSelectMode(false);
    void reloadEntries();
    void reloadTags();
    notify(t("clipboard.tags.deleted"));
  };

  const handleItem = async (item: ClipboardItem) => {
    if (selectMode) {
      togglePick(item.id);
      return;
    }
    try {
      await pasteClipboard(item.id);
      notify(t("clipboard.page.pasted"));
    } catch (e) {
      notify(String(e));
    }
  };

  const handleCopy = async (item: ClipboardItem) => {
    try {
      await copyClipboard(item.id);
      notify(t("clipboard.page.copied"));
    } catch (e) {
      notify(String(e));
    }
  };

  const submitAdd = async () => {
    const body = addText.trim();
    if (!body) return;
    const tagsToUse = addTags.length > 0 ? addTags : selected ? [selected] : [];
    try {
      await createClipboardEntry(body, tagsToUse);
      setAddOpen(false);
      setAddText("");
      setAddTags([]);
      setAddError("");
      await reloadTags();
      await reloadEntries();
      notify(t("clipboard.tags.added"));
    } catch (e) {
      // 失败原因就地显示（不只有一闪而过的 toast），否则用户会觉得「点了没反应」。
      const message = String(e instanceof Error ? e.message : e);
      setAddError(message);
      notify(message);
    }
  };

  const openEdit = (item: ClipboardItem) => {
    if (!isEditable(item.kind)) return;
    setAddError("");
    setEditing({ id: item.id, text: item.content, tags: item.tags });
  };

  const submitEdit = async () => {
    if (!editing) return;
    const body = editing.text.trim();
    if (!body) {
      setAddError(t("clipboard.tags.editEmpty"));
      return;
    }
    try {
      await updateClipboardEntry(editing.id, body, editing.tags);
      setEditing(null);
      setAddError("");
      await reloadEntries();
      await reloadTags();
      notify(t("clipboard.tags.edited"));
    } catch (e) {
      const message = String(e instanceof Error ? e.message : e);
      setAddError(message);
      notify(message);
    }
  };

  const toggleAddTag = (name: string) => {
    setAddTags((prev) => (prev.includes(name) ? prev.filter((tag) => tag !== name) : [...prev, name]));
  };

  return (
    <div
      className="absolute inset-0 flex flex-col"
      style={{ zIndex: 40, background: "var(--popover-bg, var(--island-bg))", color: "var(--island-text)" }}
    >
      <div className="flex items-center shrink-0" style={{ padding: "8px 10px 6px", gap: 6 }}>
        <button type="button" onClick={onClose} title={t("clipboard.page.back")} className="flex items-center justify-center cursor-pointer shrink-0" style={iconStyle}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5M11 6l-6 6 6 6" />
          </svg>
        </button>
        <span className="text-[11px] font-medium">{t("clipboard.tags.title")}</span>
        <div style={{ flex: 1 }} />
        <button type="button" onClick={onClose} title={t("clipboard.page.close")} className="flex items-center justify-center cursor-pointer shrink-0" style={iconStyle}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      <div className="flex flex-1 min-h-0" style={{ gap: 8, padding: "0 10px 10px" }}>
        {/* 左：标签清单 */}
        <div className="flex flex-col shrink-0" style={{ width: "42%", background: "var(--surface-1)", borderRadius: 10, border: "1px solid var(--island-border)", overflow: "hidden" }}>
          <div className="flex items-center shrink-0" style={{ padding: "7px 8px 3px" }}>
            <span className="text-[10px] font-medium">{t("clipboard.tags.list")}</span>
            <div style={{ flex: 1 }} />
            <span className="text-[9px] tabular-nums" style={{ color: "var(--island-text-muted)" }}>
              {tags.length}
            </span>
          </div>
          <div style={{ padding: "0 8px 6px" }}>
            <input
              value={newTag}
              onChange={(e) => setNewTag(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void createTag();
              }}
              placeholder={t("clipboard.tags.searchOrCreate")}
              className="w-full text-[10px] outline-none"
              style={fieldStyle}
            />
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: "0 4px 6px" }}>
            {tags.length === 0 && (
              <div className="text-[9.5px]" style={{ color: "var(--island-text-muted)", padding: "6px 6px" }}>
                {t("clipboard.tags.empty")}
              </div>
            )}
            {tags.map((tag) => {
              const on = tag.name === selected;
              return (
                <div
                  key={tag.name}
                  className="flex items-center cursor-pointer"
                  onClick={() => setSelected(tag.name)}
                  style={{
                    gap: 6,
                    height: 24,
                    padding: "0 6px",
                    borderRadius: 6,
                    marginBottom: 1,
                    background: on ? "var(--surface-2)" : "transparent",
                  }}
                >
                  <span style={{ width: 6, height: 6, borderRadius: 999, background: tagColor(tag), flexShrink: 0 }} />
                  {renaming?.from === tag.name ? (
                    <input
                      autoFocus
                      value={renaming.to}
                      onChange={(e) => setRenaming({ from: tag.name, to: e.target.value })}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void commitRename();
                        if (e.key === "Escape") setRenaming(null);
                      }}
                      onBlur={() => void commitRename()}
                      className="flex-1 min-w-0 text-[10px] outline-none"
                      style={fieldStyle}
                    />
                  ) : (
                    <span
                      className="flex-1 min-w-0 text-[10px]"
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      title={tag.name}
                    >
                      {tag.name}
                    </span>
                  )}
                  <span className="text-[9px] tabular-nums shrink-0" style={{ color: "var(--island-text-muted)" }}>
                    {tag.count}
                  </span>
                  <button
                    type="button"
                    title={t("clipboard.tags.rename")}
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenaming({ from: tag.name, to: tag.name });
                    }}
                    className="cursor-pointer shrink-0 flex items-center"
                    style={miniIconStyle}
                  >
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M4 20h4l10-10-4-4L4 16z" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    title={t("clipboard.tags.delete")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeTag(tag.name);
                    }}
                    className="cursor-pointer shrink-0 flex items-center"
                    style={{ ...miniIconStyle, color: "var(--danger, #D24545)" }}
                  >
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13" />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* 右：条目区 */}
        <div className="flex flex-col flex-1 min-w-0 relative" style={{ background: "var(--surface-1)", borderRadius: 10, border: "1px solid var(--island-border)", overflow: "hidden" }}>
          <div className="flex items-center shrink-0" style={{ gap: 6, padding: "7px 8px 4px" }}>
            <div className="flex items-center min-w-0" style={{ gap: 4, flex: 1, overflow: "hidden" }}>
              <span
                className="shrink-0 text-[9.5px]"
                style={{ color: "var(--island-text-muted)" }}
                title={t("clipboard.tags.selectedHint")}
              >
                #
              </span>
              <span className="text-[10px] font-medium truncate">{selectedTag?.name ?? t("clipboard.tags.none")}</span>
              <span className="text-[9px] tabular-nums shrink-0" style={{ color: "var(--island-text-muted)" }}>
                {selectedTag?.count ?? 0}
              </span>
            </div>
            <button
              type="button"
              title={t("clipboard.tags.selectMode")}
              onClick={() => {
                setSelectMode((v) => !v);
                setPicked(new Set());
              }}
              className="cursor-pointer shrink-0 flex items-center justify-center"
              style={{ ...toolButtonStyle, color: selectMode ? "var(--accent, #0A84FF)" : "var(--island-text-muted)" }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="4" y="4" width="16" height="16" rx="3" />
                <path d="M8 12.5l3 3 5-6" />
              </svg>
            </button>
            <button
              type="button"
              title={t("clipboard.tags.viewList")}
              onClick={() => setView("list")}
              className="cursor-pointer shrink-0 flex items-center justify-center"
              style={{ ...toolButtonStyle, color: view === "list" ? "var(--island-text)" : "var(--island-text-muted)" }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            <button
              type="button"
              title={t("clipboard.tags.viewCard")}
              onClick={() => setView("card")}
              className="cursor-pointer shrink-0 flex items-center justify-center"
              style={{ ...toolButtonStyle, color: view === "card" ? "var(--island-text)" : "var(--island-text-muted)" }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                <rect x="4" y="4" width="7" height="7" rx="2" />
                <rect x="13" y="4" width="7" height="7" rx="2" />
                <rect x="4" y="13" width="7" height="7" rx="2" />
                <rect x="13" y="13" width="7" height="7" rx="2" />
              </svg>
            </button>
          </div>

          <div style={{ padding: "0 8px 4px" }}>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("clipboard.tags.searchEntries")}
              className="w-full text-[10px] outline-none"
              style={fieldStyle}
            />
          </div>

          <div ref={listRef} style={{ flex: 1, overflowY: "auto", padding: "2px 8px 44px" }}>
            {entries.length === 0 ? (
              <div className="text-[9.5px]" style={{ color: "var(--island-text-muted)", padding: 8, lineHeight: 1.6 }}>
                {selected ? t("clipboard.tags.entriesEmpty") : t("clipboard.tags.none")}
              </div>
            ) : view === "card" ? (
              <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                {entries.map((item) => {
                  const on = picked.has(item.id);
                  return (
                    <div
                      key={item.id}
                      onClick={() => void handleItem(item)}
                      className="cursor-pointer relative"
                      style={{
                        borderRadius: 8,
                        border: `1px solid ${on ? "var(--accent, #0A84FF)" : "var(--island-border)"}`,
                        background: on ? "color-mix(in srgb, var(--accent, #0A84FF) 14%, transparent)" : "var(--surface-2)",
                        padding: "6px 7px",
                        minHeight: 62,
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div className="flex items-center" style={{ gap: 4 }}>
                        <span className="text-[8.5px] tabular-nums shrink-0" style={{ color: "var(--island-text-muted)" }}>
                          {KIND_GLYPH[item.kind] ?? "T"}
                        </span>
                        {selectMode && (
                          <span
                            className="shrink-0"
                            style={{
                              width: 9,
                              height: 9,
                              borderRadius: 3,
                              border: "1px solid var(--island-border)",
                              background: on ? "var(--accent, #0A84FF)" : "transparent",
                            }}
                          />
                        )}
                        <div style={{ flex: 1 }} />
                        {!selectMode && (
                          <>
                            {isEditable(item.kind) && (
                              <button
                                type="button"
                                title={t("clipboard.tags.editEntry")}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openEdit(item);
                                }}
                                className="cursor-pointer shrink-0 flex items-center"
                                style={miniIconStyle}
                              >
                                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M4 20h4L20 8l-4-4L4 16z" />
                                </svg>
                              </button>
                            )}
                            <button
                              type="button"
                              title={t("clipboard.page.copy")}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleCopy(item);
                              }}
                              className="cursor-pointer shrink-0 flex items-center"
                              style={miniIconStyle}
                            >
                              <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
                                <rect x="9" y="9" width="11" height="11" rx="2" />
                                <path d="M5 15V5h10" />
                              </svg>
                            </button>
                          </>
                        )}
                      </div>
                      <div
                        className="text-[9.5px]"
                        style={{
                          display: "-webkit-box",
                          WebkitLineClamp: 3,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                          lineHeight: 1.4,
                          wordBreak: "break-all",
                        }}
                      >
                        {item.preview}
                      </div>
                      <div style={{ flex: 1 }} />
                      <div className="flex items-center" style={{ gap: 4 }}>
                        <span className="text-[8.5px] tabular-nums" style={{ color: "var(--island-text-muted)" }}>
                          {dateLabel(item.timestamp)}
                        </span>
                        <div style={{ flex: 1 }} />
                        {item.tags.slice(0, 2).map((tag) => (
                          <span
                            key={tag}
                            className="text-[8px] truncate"
                            style={{ color: "var(--island-text-muted)", maxWidth: 46 }}
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              entries.map((item) => {
                const on = picked.has(item.id);
                return (
                  <div
                    key={item.id}
                    onClick={() => void handleItem(item)}
                    className="flex items-center cursor-pointer"
                    style={{
                      gap: 6,
                      height: 26,
                      padding: "0 6px",
                      borderRadius: 6,
                      marginBottom: 1,
                      background: on ? "color-mix(in srgb, var(--accent, #0A84FF) 14%, transparent)" : "transparent",
                    }}
                  >
                    {selectMode && (
                      <span
                        className="shrink-0"
                        style={{
                          width: 9,
                          height: 9,
                          borderRadius: 3,
                          border: "1px solid var(--island-border)",
                          background: on ? "var(--accent, #0A84FF)" : "transparent",
                        }}
                      />
                    )}
                    <span className="text-[8.5px] tabular-nums shrink-0" style={{ color: "var(--island-text-muted)", width: 14 }}>
                      {KIND_GLYPH[item.kind] ?? "T"}
                    </span>
                    <span
                      className="text-[10px] flex-1 min-w-0 truncate"
                      style={{ opacity: 0.9 }}
                    >
                      {item.preview}
                    </span>
                    <span className="text-[8.5px] tabular-nums shrink-0" style={{ color: "var(--island-text-muted)" }}>
                      {dateLabel(item.timestamp)}
                    </span>
                    {!selectMode && isEditable(item.kind) && (
                      <button
                        type="button"
                        title={t("clipboard.tags.editEntry")}
                        onClick={(e) => {
                          e.stopPropagation();
                          openEdit(item);
                        }}
                        className="cursor-pointer shrink-0 flex items-center"
                        style={miniIconStyle}
                      >
                        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M4 20h4L20 8l-4-4L4 16z" />
                        </svg>
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {selectMode && picked.size > 0 && (
            <div className="absolute flex items-center" style={{ left: 8, right: 8, bottom: 8, gap: 6 }}>
              <button
                type="button"
                onClick={() => void removePicked()}
                className="cursor-pointer text-[10px]"
                style={{
                  flex: 1,
                  height: 26,
                  borderRadius: 7,
                  border: "none",
                  background: "var(--danger, #D24545)",
                  color: "#fff",
                  fontWeight: 600,
                }}
              >
                {t("clipboard.tags.batchDelete", { n: picked.size })}
              </button>
            </div>
          )}

          {!selectMode && (
            <button
              type="button"
              title={t("clipboard.tags.addEntry")}
              onClick={() => {
                setAddText("");
                setAddTags(selected ? [selected] : []);
                setAddOpen(true);
              }}
              className="absolute flex items-center justify-center cursor-pointer"
              style={{
                right: 10,
                bottom: 10,
                width: 30,
                height: 30,
                borderRadius: 999,
                border: "none",
                background: "var(--accent, #0A84FF)",
                color: "#fff",
                boxShadow: "0 6px 16px rgba(0,0,0,0.35)",
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {addOpen && (
        <div
          className="absolute inset-0 flex items-center justify-center"
          style={{ zIndex: 45, background: "rgba(0,0,0,0.42)", backdropFilter: "blur(2px)" }}
          onClick={() => setAddOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 300,
              maxWidth: "calc(100% - 20px)",
              borderRadius: 12,
              border: "1px solid var(--island-border)",
              background: "var(--popover-bg, var(--island-bg))",
              boxShadow: "var(--popover-shadow, 0 18px 48px rgba(0,0,0,0.45))",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div className="text-[11px] font-medium">{t("clipboard.tags.addTitle")}</div>
            <textarea
              autoFocus
              value={addText}
              onChange={(e) => setAddText(e.target.value)}
              placeholder={t("clipboard.tags.addPlaceholder")}
              className="text-[10px] outline-none"
              style={{ ...fieldStyle, height: 78, padding: 7, resize: "none", lineHeight: 1.5 }}
            />
            <div className="flex flex-wrap" style={{ gap: 4, maxHeight: 48, overflowY: "auto" }}>
              {tags.map((tag) => {
                const on = addTags.includes(tag.name);
                return (
                  <button
                    key={tag.name}
                    type="button"
                    onClick={() => toggleAddTag(tag.name)}
                    className="cursor-pointer text-[9px]"
                    style={{
                      padding: "2px 6px",
                      borderRadius: 999,
                      border: `1px solid ${on ? "var(--accent, #0A84FF)" : "var(--island-border)"}`,
                      background: on ? "color-mix(in srgb, var(--accent, #0A84FF) 18%, transparent)" : "transparent",
                      color: on ? "var(--island-text)" : "var(--island-text-muted)",
                    }}
                  >
                    {tag.name}
                  </button>
                );
              })}
            </div>
            {addError ? (
              <div className="text-[9.5px] leading-[1.5]" style={{ color: "var(--danger, #D24545)" }}>
                {addError}
              </div>
            ) : null}
            <div className="flex justify-end" style={{ gap: 6 }}>
              <ModalButton label={t("clipboard.page.cancel")} onClick={() => setAddOpen(false)} />
              <ModalButton label={t("clipboard.tags.addConfirm")} primary onClick={() => void submitAdd()} />
            </div>
          </div>
        </div>
      )}

      {editing && (
        <div
          className="absolute inset-0 flex items-center justify-center"
          style={{ zIndex: 46, background: "rgba(0,0,0,0.42)", backdropFilter: "blur(2px)" }}
          onClick={() => setEditing(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 320,
              maxWidth: "calc(100% - 20px)",
              borderRadius: 12,
              border: "1px solid var(--island-border)",
              background: "var(--popover-bg, var(--island-bg))",
              boxShadow: "var(--popover-shadow, 0 18px 48px rgba(0,0,0,0.45))",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div className="text-[11px] font-medium">{t("clipboard.tags.editTitle")}</div>
            <textarea
              autoFocus
              value={editing.text}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              className="text-[10px] outline-none"
              style={{ ...fieldStyle, height: 96, padding: 7, resize: "none", lineHeight: 1.5 }}
            />
            <div className="flex flex-wrap" style={{ gap: 4, maxHeight: 48, overflowY: "auto" }}>
              {tags.map((tag) => {
                const on = editing.tags.includes(tag.name);
                return (
                  <button
                    key={tag.name}
                    type="button"
                    onClick={() =>
                      setEditing({
                        ...editing,
                        tags: on
                          ? editing.tags.filter((name) => name !== tag.name)
                          : [...editing.tags, tag.name],
                      })
                    }
                    className="cursor-pointer text-[9px]"
                    style={{
                      padding: "2px 6px",
                      borderRadius: 999,
                      border: `1px solid ${on ? "var(--accent, #0A84FF)" : "var(--island-border)"}`,
                      background: on ? "color-mix(in srgb, var(--accent, #0A84FF) 18%, transparent)" : "transparent",
                      color: on ? "var(--island-text)" : "var(--island-text-muted)",
                    }}
                  >
                    {tag.name}
                  </button>
                );
              })}
            </div>
            {addError ? (
              <div className="text-[9.5px] leading-[1.5]" style={{ color: "var(--danger, #D24545)" }}>
                {addError}
              </div>
            ) : null}
            <div className="flex justify-end" style={{ gap: 6 }}>
              <ModalButton label={t("clipboard.page.cancel")} onClick={() => setEditing(null)} />
              <ModalButton label={t("clipboard.tags.editConfirm")} primary onClick={() => void submitEdit()} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const iconStyle: React.CSSProperties = {
  width: 20,
  height: 20,
  borderRadius: 999,
  border: "1px solid var(--island-border)",
  background: "transparent",
  color: "var(--island-text-muted)",
};

const fieldStyle: React.CSSProperties = {
  height: 24,
  padding: "0 7px",
  borderRadius: 6,
  border: "1px solid var(--island-border)",
  background: "var(--surface-2)",
  color: "var(--island-text)",
};

const toolButtonStyle: React.CSSProperties = {
  width: 20,
  height: 20,
  borderRadius: 5,
  border: "1px solid var(--island-border)",
  background: "transparent",
};

const miniIconStyle: React.CSSProperties = {
  background: "transparent",
  border: "none",
  padding: 0,
  color: "var(--island-text-muted)",
  opacity: 0.75,
};

function ModalButton({
  label,
  onClick,
  primary,
}: {
  label: string;
  onClick: () => void;
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="cursor-pointer text-[10px]"
      style={{
        height: 24,
        padding: "0 10px",
        borderRadius: 6,
        border: primary ? "none" : "1px solid var(--island-border)",
        background: primary ? "var(--accent, #0A84FF)" : "transparent",
        color: primary ? "#fff" : "var(--island-text)",
        fontWeight: primary ? 600 : 400,
      }}
    >
      {label}
    </button>
  );
}

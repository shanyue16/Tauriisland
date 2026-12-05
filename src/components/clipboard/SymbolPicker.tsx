import { useEffect, useMemo, useState } from "react";
import { useI18n } from "../../languages";
import { SYMBOL_GROUPS, rememberSymbol, recentSymbols } from "./symbols";

/**
 * 符号面板（整窗）。
 *
 * 按微软输入法「表情符号等」的分组组织：常规标点 / 货币 / 拉丁 / 几何 /
 * 数学 / 其他 / 语言，外加一个「最近」。
 *
 * 点一下就写进剪贴板，但**不关面板** —— 用户常常要连挑几个（比如拼一个
 * 数学式），关掉再打开会很烦。父组件负责写剪贴板与提示。
 */
export default function SymbolPicker({
  onClose,
  onPick,
}: {
  onClose: () => void;
  /** 返回是否写入成功；失败时面板保持打开，用户能看到错误提示。 */
  onPick: (symbol: string) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [group, setGroup] = useState<string>(SYMBOL_GROUPS[0].key);
  const [bump, setBump] = useState(0);

  // 最近用过的一栏会随点击变化，点一次就让组件重算一次
  const recent = useMemo(() => (bump >= 0 ? [...recentSymbols] : []), [bump]);

  const active = SYMBOL_GROUPS.find((g) => g.key === group) ?? SYMBOL_GROUPS[0];

  const pick = async (symbol: string) => {
    const ok = await onPick(symbol);
    if (ok) {
      rememberSymbol(symbol);
      setBump((n) => n + 1);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const chips = [
    ...(recent.length > 0 ? [{ key: "__recent", label: t("clipboard.symbols.groupRecent") }] : []),
    ...SYMBOL_GROUPS.map((g) => ({ key: g.key, label: t(g.labelKey) })),
  ];
  const items = group === "__recent" ? recent : active.items;
  const label =
    group === "__recent" ? t("clipboard.symbols.groupRecent") : t(active.labelKey);

  return (
    <div
      className="absolute inset-0 flex flex-col"
      style={{
        zIndex: 40,
        background: "var(--popover-bg, var(--island-bg))",
        color: "var(--island-text)",
      }}
    >
      {/* 标题栏：返回箭头 + 标题 + 关闭（与系统面板的布局对齐） */}
      <div className="flex items-center shrink-0" style={{ padding: "8px 10px 4px", gap: 6 }}>
        <button
          type="button"
          onClick={onClose}
          title={t("clipboard.page.back")}
          className="flex items-center justify-center cursor-pointer shrink-0"
          style={iconButtonStyle}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5M11 6l-6 6 6 6" />
          </svg>
        </button>
        <span className="text-[11px] font-medium" style={{ opacity: 0.9 }}>
          {t("clipboard.page.symbols")}
        </span>
        <div style={{ flex: 1 }} />
        <button
          type="button"
          onClick={onClose}
          title={t("clipboard.page.close")}
          className="flex items-center justify-center cursor-pointer shrink-0"
          style={iconButtonStyle}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>

      {/* 分组切换：横向可滚，激活项加下划线（微软面板的观感） */}
      <div
        className="flex shrink-0 items-center"
        style={{ gap: 10, padding: "0 10px", overflowX: "auto", overflowY: "hidden" }}
      >
        {chips.map((chip) => {
          const on = chip.key === group;
          return (
            <button
              key={chip.key}
              type="button"
              onClick={() => setGroup(chip.key)}
              className="cursor-pointer shrink-0"
              style={{
                background: "transparent",
                border: "none",
                padding: "4px 0 5px",
                fontSize: 10,
                fontWeight: on ? 600 : 400,
                color: on ? "var(--island-text)" : "var(--island-text-muted)",
                borderBottom: `2px solid ${on ? "var(--accent, #0A84FF)" : "transparent"}`,
                transition: "color 120ms ease, border-color 120ms ease",
              }}
            >
              {chip.label}
            </button>
          );
        })}
      </div>

      {/* 正文：分组名 + 网格（格子 34px，比原来 22px 更好点） */}
      <div
        className="flex-1 min-h-0"
        style={{ overflowY: "auto", padding: "8px 10px 12px" }}
      >
        <div
          className="text-[9.5px]"
          style={{ color: "var(--island-text-muted)", marginBottom: 6, letterSpacing: 0.3 }}
        >
          {label}
        </div>
        <div className="grid" style={{ gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
          {items.map((symbol, index) => (
            <button
              key={`${symbol}-${index}`}
              type="button"
              onClick={() => void pick(symbol)}
              title={`${symbol} · ${t("clipboard.symbols.copyHint")}`}
              className="cursor-pointer flex items-center justify-center"
              style={{
                height: 32,
                borderRadius: 6,
                border: "1px solid var(--island-border)",
                background: "var(--surface-1)",
                color: "var(--island-text)",
                fontSize: 14,
                lineHeight: 1,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--surface-2)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "var(--surface-1)";
              }}
            >
              {symbol}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

const iconButtonStyle: React.CSSProperties = {
  width: 20,
  height: 20,
  borderRadius: 999,
  border: "1px solid var(--island-border)",
  background: "transparent",
  color: "var(--island-text-muted)",
};

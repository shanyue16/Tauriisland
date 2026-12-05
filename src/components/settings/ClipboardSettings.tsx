/**
 * 设置 → 剪贴板。
 *
 * 这里只放**开关与存储位置**：采集在 Rust 侧（`src-tauri/src/clipboard.rs`），
 * 历史浏览在岛的剪贴板页（`src/pages/ClipboardPage.tsx`）——两处都列一遍
 * 「最近记录」只会重复，用户明确要求去掉。
 *
 * 设置窗口是草稿语义（改动即时预览、保存才落盘），而采集是真后台：
 * 开关一变，设置窗口里的预览值就会经 `useClipboardSync` 下发给 Rust，
 * 所以这里不需要额外的「应用」按钮。
 */
import { useCallback, useEffect, useState } from "react";
import SoundPicker from "./SoundPicker";
import Section from "./Section";
import Dropdown from "./Dropdown";
import { FIELD_STYLE } from "./styles";
import { useSettings } from "../../stores/settings";
import { useI18n } from "../../languages";
import {
  clearClipboard,
  clipboardStats,
  exportTiezDatabase,
  importTiezDatabase,
  openClipboardFolder,
  type ClipboardStats,
  type TiezExportReport,
  type TiezImportReport,
} from "../../services/clipboard";

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 提示样式的两个选项：岛内新通知提醒 / 鼠标旁 2.5 秒小窗。 */
const TOAST_MODE_OPTIONS: { key: "notice" | "popup"; labelKey: string }[] = [
  { key: "notice", labelKey: "settings.clipboard.toastModeNotice" },
  { key: "popup", labelKey: "settings.clipboard.toastModePopup" },
];

export default function ClipboardSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();

  const [stats, setStats] = useState<ClipboardStats | null>(null);
  const [note, setNote] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [excludeDraft, setExcludeDraft] = useState(settings.clipboardExcludeApps.join(", "));
  const [importing, setImporting] = useState(false);
  const [report, setReport] = useState<TiezImportReport | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<TiezExportReport | null>(null);
  // 两条草稿：输入过程不能被每次设置变化打断（回车/失焦才提交）
  const [limitDraft, setLimitDraft] = useState(String(settings.clipboardMaxEntries));

  const refresh = useCallback(async () => {
    setStats(await clipboardStats());
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, settings.clipboardEnabled]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 2600);
    return () => window.clearTimeout(timer);
  }, [note]);

  // 外部保存/回滚时把草稿拉回设置里的值
  useEffect(() => {
    setExcludeDraft(settings.clipboardExcludeApps.join(", "));
  }, [settings.clipboardExcludeApps]);

  useEffect(() => {
    setLimitDraft(String(settings.clipboardMaxEntries));
  }, [settings.clipboardMaxEntries]);


  const commitExclude = (raw: string) => {
    const list = raw
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const current = settings.clipboardExcludeApps;
    if (list.length === current.length && list.every((v, i) => v === current[i])) return;
    updateSettings({ clipboardExcludeApps: list });
  };

  const commitLimit = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    const next = Number.isFinite(parsed) ? Math.max(0, Math.min(99999, parsed)) : 0;
    setLimitDraft(String(next));
    if (next !== settings.clipboardMaxEntries) updateSettings({ clipboardMaxEntries: next });
  };


  const handleClear = async () => {
    setConfirmClear(false);
    try {
      await clearClipboard();
      setNote(t("settings.clipboard.cleared"));
      void refresh();
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    }
  };

  const handleOpenFolder = async () => {
    try {
      await openClipboardFolder();
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    }
  };

  // 从 TieZ 的库导入：只读源库，把条目与标签拷进我们的库；导入后一切可编辑。
  const handleImport = async () => {
    if (importing) return;
    setImporting(true);
    setReport(null);
    try {
      const result = await importTiezDatabase();
      setReport(result);
      setNote(
        t("settings.clipboard.importDone", {
          imported: result.imported,
          skipped: result.skipped,
        })
      );
      void refresh();
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    } finally {
      setImporting(false);
    }
  };

  // 导出：后端自己挑目录（剪贴板目录下的 export-<时间戳>），导完提示路径。
  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    setExported(null);
    try {
      const result = await exportTiezDatabase();
      setExported(result);
      setNote(t("settings.clipboard.exportDone", { count: result.exported }));
    } catch (e) {
      setNote(String(e instanceof Error ? e.message : e));
    } finally {
      setExporting(false);
    }
  };

  const switchCls = (on: boolean) => `switch shrink-0${on ? " active" : ""}`;
  const rowTitle = "text-[12.5px] font-medium";
  const rowHint = "text-[11px] leading-[1.5]";
  const hintColor = { color: "var(--island-text-muted)" } as const;
  const btnBase = "px-2.5 py-1 rounded-md text-[11px]";

  const renderSwitchRow = (
    key: string,
    labelKey: string,
    hintKey: string,
    value: boolean
  ) => (
    <div key={key} className="flex items-start gap-3">
      <div className="flex-1 min-w-0">
        <div className={rowTitle}>{t(`settings.clipboard.${labelKey}`)}</div>
        <div className={rowHint} style={hintColor}>
          {t(`settings.clipboard.${hintKey}`)}
        </div>
      </div>
      <div
        className={switchCls(value)}
        onClick={() => updateSettings({ [key]: !value } as never)}
      />
    </div>
  );

  return (
    <div className="space-y-5">
      <Section card label={t("settings.clipboard.history")}>
        {renderSwitchRow(
          "clipboardEnabled",
          "enable",
          "enableHint",
          settings.clipboardEnabled
        )}
        {renderSwitchRow(
          "clipboardCaptureFiles",
          "captureFiles",
          "captureFilesHint",
          settings.clipboardCaptureFiles
        )}
        {renderSwitchRow(
          "clipboardCaptureRichText",
          "captureRichText",
          "captureRichTextHint",
          settings.clipboardCaptureRichText
        )}
        {renderSwitchRow(
          "clipboardIgnorePasswordManagers",
          "ignorePasswordManagers",
          "ignorePasswordManagersHint",
          settings.clipboardIgnorePasswordManagers
        )}

        <div>
          <div className={rowTitle}>{t("settings.clipboard.excludeApps")}</div>
          <div className={rowHint} style={hintColor}>
            {t("settings.clipboard.excludeAppsHint")}
          </div>
          <input
            className="w-full mt-2 text-[12px] px-3 py-1.5 rounded-md outline-none"
            style={FIELD_STYLE}
            value={excludeDraft}
            placeholder={t("settings.clipboard.excludeAppsPlaceholder")}
            onChange={(e) => setExcludeDraft(e.target.value)}
            onBlur={() => commitExclude(excludeDraft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </div>
      </Section>

      {/* 行为：合并、持久化、上限、粘贴后动作 —— 与 TieZ 的设置项对齐 */}
      <Section card label={t("settings.clipboard.behavior")}>
        {renderSwitchRow(
          "clipboardMergeDuplicates",
          "mergeDuplicates",
          "mergeDuplicatesHint",
          settings.clipboardMergeDuplicates
        )}
        {renderSwitchRow(
          "clipboardPersistent",
          "persistent",
          "persistentHint",
          settings.clipboardPersistent
        )}

        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className={rowTitle}>{t("settings.clipboard.maxEntries")}</div>
            <div className={rowHint} style={hintColor}>
              {t("settings.clipboard.maxEntriesHint")}
            </div>
          </div>
          <input
            type="number"
            min={0}
            max={99999}
            className="w-[92px] shrink-0 text-[12px] px-2 py-1 rounded-md outline-none text-right"
            style={FIELD_STYLE}
            value={limitDraft}
            onChange={(e) => setLimitDraft(e.target.value)}
            onBlur={() => commitLimit(limitDraft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        </div>

        {renderSwitchRow(
          "clipboardDeleteAfterPaste",
          "deleteAfterPaste",
          "deleteAfterPasteHint",
          settings.clipboardDeleteAfterPaste
        )}
        {renderSwitchRow(
          "clipboardPinAfterPaste",
          "pinAfterPaste",
          "pinAfterPasteHint",
          settings.clipboardPinAfterPaste
        )}
      </Section>

      {/* 提示：复制/粘贴后怎么提醒、要不要连外部复制也提醒 */}
      <Section card label={t("settings.clipboard.toastTitle")}>
        {renderSwitchRow(
          "clipboardNotifyCopy",
          "notifyCopy",
          "notifyCopyHint",
          settings.clipboardNotifyCopy
        )}

        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className={rowTitle}>{t("settings.clipboard.toastMode")}</div>
            <div className={rowHint} style={hintColor}>
              {t("settings.clipboard.toastModeHint")}
            </div>
          </div>
          <div style={{ width: 132 }} className="shrink-0">
            <Dropdown<"notice" | "popup">
              value={settings.clipboardToastMode}
              options={TOAST_MODE_OPTIONS}
              onChange={(v) => updateSettings({ clipboardToastMode: v })}
              t={t}
              ariaLabel={t("settings.clipboard.toastMode")}
            />
          </div>
        </div>
      </Section>

      {/* 提示音效：和通知音同一套素材与自定义音效库，但选择独立 */}
      <Section card label={t("settings.clipboard.soundTitle")}>
        {renderSwitchRow(
          "clipboardSoundEnabled",
          "soundEnabled",
          "soundEnabledHint",
          settings.clipboardSoundEnabled
        )}
        {settings.clipboardSoundEnabled && <SoundPicker kind="clipboard" />}
      </Section>

      {/* 快捷键：Ctrl+Space 与 Win+V 都可自定义/开关，钩子由 Rust 侧安装 */}
      <Section card label={t("settings.clipboard.shortcut")}>
        {renderSwitchRow(
          "clipboardWinVShortcut",
          "winVShortcut",
          "winVShortcutHint",
          settings.clipboardWinVShortcut
        )}
      </Section>

      <Section card label={t("settings.clipboard.storage")}>
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className={rowHint} style={hintColor}>
              {stats
                ? t("settings.clipboard.statsLine", {
                    total: stats.total,
                    size: humanSize(stats.attachmentBytes),
                  })
                : t("settings.clipboard.recentHint")}
            </div>
            {stats ? (
              <div className="mt-1 text-[9.5px] break-all" style={hintColor}>
                {t("settings.clipboard.dbPath", { path: stats.dbPath })}
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              className={btnBase}
              style={{ background: "var(--surface-2)", color: "var(--island-text)" }}
              onClick={() => void handleOpenFolder()}
            >
              {t("settings.clipboard.openFolder")}
            </button>
            <button
              className={btnBase}
              style={{ color: "var(--danger, #D24545)", background: "transparent" }}
              onClick={() => setConfirmClear(true)}
            >
              {t("settings.clipboard.clear")}
            </button>
          </div>
        </div>
        <div className={rowHint} style={hintColor}>
          {t("settings.clipboard.clearHint")}
        </div>
      </Section>

      {/*
        从 TieZ 导入 / 导出为 TieZ：导入是只读源库拷贝进我们的库（导入后归我们管），
        导出是在剪贴板目录下新建一份 TieZ 能直接打开的库，绝不覆盖已有文件。
      */}
      <Section card label={t("settings.clipboard.importTiezTitle")}>
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className={rowHint} style={hintColor}>
              {t("settings.clipboard.importTiezHint")}
            </div>
            {report ? (
              <div className="mt-2 text-[10.5px] leading-[1.6]" style={hintColor}>
                <div>
                  {t("settings.clipboard.importDone", {
                    imported: report.imported,
                    skipped: report.skipped,
                  })}
                </div>
                <div>
                  {t("settings.clipboard.importDetail", {
                    tags: report.savedTags,
                    files: report.attachments,
                  })}
                </div>
                {report.errors.slice(0, 3).map((item) => (
                  <div key={item} style={{ color: "var(--danger, #D24545)" }}>
                    {item}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              className={btnBase}
              style={{
                background: importing ? "var(--surface-2)" : "var(--accent, #2563EB)",
                color: importing ? "var(--island-text-muted)" : "#fff",
                opacity: importing ? 0.7 : 1,
              }}
              disabled={importing}
              onClick={() => void handleImport()}
            >
              {importing ? t("settings.clipboard.importing") : t("settings.clipboard.importTiez")}
            </button>
          </div>
        </div>

        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className={rowHint} style={hintColor}>
              {t("settings.clipboard.exportTiezHint")}
            </div>
            {exported ? (
              <div className="mt-2 text-[10.5px] leading-[1.6] break-all" style={hintColor}>
                <div>
                  {t("settings.clipboard.exportDone", { count: exported.exported })}
                </div>
                <div>{exported.path}</div>
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              className={btnBase}
              style={{
                background: "var(--surface-2)",
                color: exporting ? "var(--island-text-muted)" : "var(--island-text)",
                opacity: exporting ? 0.7 : 1,
              }}
              disabled={exporting}
              onClick={() => void handleExport()}
            >
              {exporting ? t("settings.clipboard.exporting") : t("settings.clipboard.exportTiez")}
            </button>
          </div>
        </div>
      </Section>

      {note ? (
        <div
          className="fixed left-1/2 -translate-x-1/2 bottom-5 px-3 py-1.5 rounded-lg text-[11px] z-30"
          style={{
            background: "var(--popover-bg, #fff)",
            color: "var(--island-text)",
            boxShadow: "var(--popover-shadow, 0 10px 26px rgba(0,0,0,0.2))",
          }}
        >
          {note}
        </div>
      ) : null}

      {confirmClear ? (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-6"
          style={{ background: "rgba(0,0,0,0.42)", backdropFilter: "blur(2px)" }}
          onClick={() => setConfirmClear(false)}
        >
          <div
            className="rounded-[14px] p-[18px]"
            style={{
              width: 340,
              maxWidth: "100%",
              background: "var(--popover-bg, #fff)",
              color: "var(--island-text)",
              border: "1px solid var(--island-border, rgba(0,0,0,0.10))",
              boxShadow: "0 18px 48px rgba(0,0,0,0.35)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[13px] font-semibold">{t("settings.clipboard.clearTitle")}</div>
            <div
              className="mt-2 text-[11.5px] leading-[1.6]"
              style={{ color: "var(--island-text-muted)" }}
            >
              {t("settings.clipboard.clearBody")}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                className="px-3 py-1 rounded-md text-[11px]"
                style={{ background: "var(--surface-2)", color: "var(--island-text)" }}
                onClick={() => setConfirmClear(false)}
              >
                {t("settings.clipboard.cancel")}
              </button>
              <button
                className="px-3 py-1 rounded-md text-[11px] text-white"
                style={{ background: "var(--danger, #D24545)" }}
                onClick={() => void handleClear()}
              >
                {t("settings.clipboard.clearConfirm")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

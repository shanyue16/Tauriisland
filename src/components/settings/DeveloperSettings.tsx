import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../i18n";
import { useSettings } from "../../stores/settings";
import Toggle from "./Toggle";

type AppLogInfo = {
  path: string | null;
  persist: boolean;
  integrity: string | null;
  hint: string;
};

const TAIL_LINES = 200;
const REFRESH_MS = 1500;

/**
 * 上一次导出的落盘路径。
 *
 * 存在模块作用域而不是组件状态：切到别的分区再回来不要丢，但应用重启后要清空
 * （用户要求「路径显示不加时间限制，下次打开应用时刷新」）。设置窗口是独立
 * webview，重开设置窗口同样会重置 —— 都算「下次打开」。
 */
let lastExportPath: string | null = null;

/**
 * 设置页「开发者」分区：把 release 版看不见的启动日志搬到界面上。
 *
 * 为什么值得单独一栏：这个应用的典型故障是「双击没反应 / 只有管理员能开」，
 * 而 release 版没有控制台，用户唯一能提供的就是日志文件。让他在应用里直接
 * 看到、复制、导出，比每次都去 %LOCALAPPDATA% 翻文件快得多。
 *
 * 「写入本地文件」默认开（便于事后排查），关掉后日志只留在内存里，界面仍可见。
 */
export default function DeveloperSettings() {
  const { t } = useI18n();
  const { settings, updateSettings } = useSettings();
  const [info, setInfo] = useState<AppLogInfo | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  /** 上一次导出的落盘路径：常驻显示，不超时消失（下次打开应用才清空） */
  const [exportPath, setExportPath] = useState<string | null>(lastExportPath);
  const preRef = useRef<HTMLPreElement | null>(null);
  const stickToBottom = useRef(true);

  const load = useCallback(async () => {
    try {
      const [i, l] = await Promise.all([
        invoke<AppLogInfo>("app_log_info"),
        invoke<string[]>("app_log_tail", { maxLines: TAIL_LINES }),
      ]);
      setInfo(i);
      setLines(l);
    } catch {
      // 取不到就保持上一次的内容，页面上还有「日志不可写」的提示
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  // 设置是「写入本地文件」的真源：进页面时先把持久化的开关推给后端，
  // 否则用户关掉后重开应用又会被默认值打开。
  useEffect(() => {
    void invoke("app_log_set_persist", { enabled: settings.logToFile }).catch(() => {});
  }, [settings.logToFile]);

  useEffect(() => {
    const el = preRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const flash = (msg: string) => {
    setNote(msg);
    window.setTimeout(() => setNote(null), 2600);
  };

  const onTogglePersist = async (v: boolean) => {
    updateSettings({ logToFile: v });
    await invoke("app_log_set_persist", { enabled: v });
    await load();
  };

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      flash(t("settings.developer.copied"));
    } catch {
      flash(t("settings.developer.copyFailed"));
    }
  };

  const onExport = async () => {
    try {
      const path = await invoke<string>("app_log_export");
      // 落盘路径常驻显示（用户要求不加时间限制），只有重开应用才清空
      lastExportPath = path;
      setExportPath(path);
      setNote(null);
    } catch (e) {
      flash(String(e));
    }
  };

  const onClear = async () => {
    try {
      await invoke("app_log_clear");
      await load();
      flash(t("settings.developer.cleared"));
    } catch (e) {
      flash(String(e));
    }
  };

  const onReveal = async () => {
    try {
      await invoke("app_log_reveal");
    } catch (e) {
      flash(String(e));
    }
  };

  const btn =
    "px-2.5 py-1 rounded-md text-[11px] transition-colors disabled:opacity-40";

  return (
    <div className="space-y-4">
      <h3 className="text-[13px] font-semibold opacity-90">
        {t("settings.developer.title")}
      </h3>

      <div className="text-[11px] opacity-60 leading-relaxed">
        {t("settings.developer.desc")}
      </div>

      <div
        className="rounded-lg px-3 py-2 space-y-1.5"
        style={{ background: "var(--surface-1)" }}
      >
        <div className="flex items-start gap-2">
          <span className="text-[11px] opacity-50 shrink-0">
            {t("settings.developer.path")}
          </span>
          <span className="text-[11px] break-all opacity-80 select-text">
            {info?.hint ?? t("settings.developer.loading")}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[11px] opacity-50 shrink-0">
            {t("settings.developer.integrity")}
          </span>
          <span className="text-[11px] opacity-80 select-text">
            {info?.integrity ?? "—"}
          </span>
        </div>
      </div>

      <Toggle
        label={t("settings.developer.persist")}
        value={settings.logToFile}
        onChange={(v) => void onTogglePersist(v)}
      />

      <div className="text-[11px] opacity-50 leading-relaxed">
        {t("settings.developer.exportHint")}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={btn}
          style={{ background: "var(--surface-2)" }}
          onClick={() => void load()}
        >
          {t("settings.developer.refresh")}
        </button>
        <button
          type="button"
          className={btn}
          style={{ background: "var(--surface-2)" }}
          onClick={() => void onCopy()}
          disabled={lines.length === 0}
        >
          {t("settings.developer.copy")}
        </button>
        <button
          type="button"
          className={btn}
          style={{ background: "var(--surface-2)" }}
          onClick={() => void onExport()}
          disabled={lines.length === 0}
        >
          {t("settings.developer.export")}
        </button>
        <button
          type="button"
          className={btn}
          style={{ background: "var(--surface-2)" }}
          onClick={() => void onReveal()}
          disabled={!info?.path}
        >
          {t("settings.developer.reveal")}
        </button>
        <button
          type="button"
          className={btn}
          style={{ background: "var(--surface-2)" }}
          onClick={() => void onClear()}
        >
          {t("settings.developer.clear")}
        </button>
        {note && <span className="text-[11px] opacity-60">{note}</span>}
      </div>

      {exportPath && (
        <div className="flex items-start gap-2">
          <span className="text-[11px] opacity-50 shrink-0">
            {t("settings.developer.exportedAt")}
          </span>
          <span className="text-[11px] break-all opacity-80 select-text">
            {exportPath}
          </span>
        </div>
      )}

      <pre
        ref={preRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="rounded-lg px-3 py-2 text-[10.5px] leading-[1.55] overflow-auto select-text whitespace-pre-wrap break-all"
        style={{
          background: "var(--surface-1)",
          maxHeight: 260,
          minHeight: 120,
          fontFamily:
            'ui-monospace, "Cascadia Mono", "Consolas", monospace',
          opacity: 0.85,
        }}
      >
        {lines.length > 0
          ? lines.join("\n")
          : t("settings.developer.empty")}
      </pre>
    </div>
  );
}

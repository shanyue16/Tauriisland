import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSettings } from "../../stores/settings";
import { useI18n } from "../../languages";
import Toggle from "./Toggle";
import {
  comboFromEvent,
  displayHotkey,
  normalizeHotkey,
  sidesFromCodes,
} from "../../utils/hotkeys";
import { configureClipboard } from "../../services/clipboard";

type HotkeyField = "hotkeyQuit" | "hotkeyToggle" | "hotkeyClipboard";

export default function ShortcutsSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();
  const [recording, setRecording] = useState<HotkeyField | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");


  // 始终指向最新设置：录制结束恢复注册时要用当前值（闭包里的 settings 会旧）。
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // 录制期间按住的物理键位码：用来判断 Ctrl/Alt/Shift/Win 按的是哪一侧
  const pressedModCodesRef = useRef<Set<string>>(new Set());

  // 进本页时用当前键位重推一遍注册：注册失败只在注册瞬间发一次 hotkey://error，
  // 启动时那次失败没人听见 —— 重推一遍把错误拉到本页的监听期间显示出来。
  // 改键后的重注册由 Island 的 effect 负责，这里只在挂载时补一次。
  useEffect(() => {
    void invoke("set_hotkeys", {
      quit: normalizeHotkey(settings.hotkeyQuit, settings.distinguishSideKeys),
      toggle: normalizeHotkey(settings.hotkeyToggle, settings.distinguishSideKeys),
    }).catch(() => {
      /* 命令不可用（旧构建）时无全局快捷键 */
    });
  }, []);

  useEffect(() => {
    let unlistenErr: (() => void) | undefined;
    let unlistenOk: (() => void) | undefined;
    let cancelled = false;
    void listen<string>("hotkey://error", (e) => setError(String(e.payload ?? "")))
      .then((fn) => {
        if (cancelled) fn();
        else unlistenErr = fn;
      })
      .catch(() => {
        /* 事件系统不可用时退化为"看不到注册错误"，不影响录制 */
      });
    // 两键都注册成功的回执：把旧错误清掉（改键成功后不应残留上次的红条）
    void listen("hotkey://registered", () => setError(null))
      .then((fn) => {
        if (cancelled) fn();
        else unlistenOk = fn;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlistenErr?.();
      unlistenOk?.();
    };
  }, []);

  // 录制期间先卸掉全局热键：WM_HOTKEY 是系统级的，DOM keydown 拦不住——
  // 不卸的话用户按下 Alt+Z 录制新键时旧热键会先触发（直接退出应用）。
  // 依赖用 recording !== null 而不是 recording 本身：从框 A 切到框 B 时
  // 不能一卸一装（IPC 乱序可能把热键提前装回来），保持挂起即可。
  const recordingActive = recording !== null;
  useEffect(() => {
    if (!recordingActive) return;
    void invoke("set_hotkeys", { quit: "", toggle: "" }).catch(() => {});
    return () => {
      const s = settingsRef.current;
      void invoke("set_hotkeys", {
        quit: normalizeHotkey(s.hotkeyQuit, s.distinguishSideKeys),
        toggle: normalizeHotkey(s.hotkeyToggle, s.distinguishSideKeys),
      }).catch(() => {});
    };
  }, [recordingActive]);

  // 录制中的按键采集：捕获阶段拦截，先于岛内翻页/表单的 keydown 处理，
  // 避免按方向键选键时顺带翻了页。
  useEffect(() => {
    if (!recording) return;
    // 先记录修饰键的物理侧，主键事件里用（同一阶段，先注册的先跑）
    const trackDown = (e: KeyboardEvent) => {
      pressedModCodesRef.current.add(e.code);
    };
    const trackUp = (e: KeyboardEvent) => {
      pressedModCodesRef.current.delete(e.code);
    };
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(null);
        return;
      }
      const combo = comboFromEvent(
        e,
        sidesFromCodes(pressedModCodesRef.current),
        useSettings.getState().settings.distinguishSideKeys
      );
      if (!combo) return;
      // 录新键后旧错误已过时：先清掉，注册若再失败会由新事件补上
      setError(null);
      if (recording === "hotkeyQuit") updateSettings({ hotkeyQuit: combo });
      else if (recording === "hotkeyToggle") updateSettings({ hotkeyToggle: combo });
      else updateSettings({ clipboardHookAccelerator: combo });
      setRecording(null);
    };
    pressedModCodesRef.current.clear();
    // 录制期间把剪贴板唤出钩子临时关掉：钩子在系统层吞键，
    // 不然按 Ctrl+Space 会被它吃掉，录制页根本收不到这个组合。
    const before = useSettings.getState().settings;
    void configureClipboard({ ...before, clipboardCtrlSpaceShortcut: false });
    window.addEventListener("keydown", trackDown, true);
    window.addEventListener("keyup", trackUp, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", trackDown, true);
      window.removeEventListener("keyup", trackUp, true);
      window.removeEventListener("keydown", onKey, true);
      void configureClipboard(useSettings.getState().settings);
    };
  }, [recording, updateSettings]);

  const rows: { field: HotkeyField; label: string }[] = [
    { field: "hotkeyQuit", label: t("settings.shortcuts.quit") },
    { field: "hotkeyToggle", label: t("settings.shortcuts.toggle") },
    // 剪贴板唤出键与上面两个走同一套录制：同样受「区分左右修饰键」影响。
    { field: "hotkeyClipboard", label: t("settings.shortcuts.clipboardKey") },
  ];

  /** 三个键的当前值：剪贴板唤出键存在 `clipboardHookAccelerator` 里。 */
  const hotkeyValue = (field: HotkeyField) =>
    field === "hotkeyClipboard" ? settings.clipboardHookAccelerator : settings[field];

  // 搜索同时匹配名称与当前键位（"toggle" / "Alt+Z" 都能命中）
  const q = query.trim().toLowerCase();
  const shown = q
    ? rows.filter(({ field, label }) => {
        const shown = displayHotkey(hotkeyValue(field), settings.distinguishSideKeys);
        return label.toLowerCase().includes(q) || shown.toLowerCase().includes(q);
      })
    : rows;

  return (
    <div className="space-y-5">
      {/* 页名由设置窗口的固定标题栏给出 */}

      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("settings.shortcuts.search")}
        className="w-full text-[12px] px-3 py-1.5 rounded-md outline-none"
        style={{
          background: "var(--input-bg, rgba(0,0,0,0.2))",
          boxShadow: "inset 0 0 0 1px var(--border, rgba(0,0,0,0.12))",
          color: "inherit",
        }}
      />

      <div className="space-y-1">
        <Toggle
          label={t("settings.shortcuts.distinguishSide")}
          value={settings.distinguishSideKeys}
          onChange={(v) => updateSettings({ distinguishSideKeys: v })}
        />
        <p className="text-[10px] opacity-60 leading-relaxed pl-0.5">
          {t("settings.shortcuts.distinguishSideHint")}
        </p>
      </div>

      <div>
        {shown.map(({ field, label }) => (
          <div key={field} className="flex items-center justify-between py-1.5">
            <span className="text-[11px] opacity-80">{label}</span>
            <button
              onClick={() => {
                setError(null);
                setRecording(recording === field ? null : field);
              }}
              className="px-3 py-1.5 rounded-lg text-[11px] transition-all"
              style={{
                minWidth: 104,
                background:
                  recording === field ? "rgba(99, 102, 241, 0.18)" : "rgba(255, 255, 255, 0.06)",
                border: `1px solid ${
                  recording === field ? "rgba(99, 102, 241, 0.5)" : "rgba(255, 255, 255, 0.12)"
                }`,
                color: "inherit",
                cursor: "pointer",
              }}
            >
              {recording === field
                ? t("settings.shortcuts.recording")
                : displayHotkey(hotkeyValue(field), settings.distinguishSideKeys)}
            </button>
          </div>
        ))}
        {shown.length === 0 && (
          <div className="text-[11px] opacity-45 py-2">{t("settings.shortcuts.searchEmpty")}</div>
        )}
      </div>

      <div className="space-y-1">
        <Toggle
          label={t("settings.shortcuts.clipboard")}
          value={settings.clipboardCtrlSpaceShortcut}
          onChange={(v) => updateSettings({ clipboardCtrlSpaceShortcut: v })}
        />
        <p className="text-[10px] opacity-60 leading-relaxed pl-0.5">
          {t("settings.shortcuts.clipboardHint")}
        </p>
      </div>

      <p className="text-[10px] opacity-60 leading-relaxed">{t("settings.shortcuts.hint")}</p>

      {error && (
        <div
          className="px-3 py-2 rounded-lg text-[11px]"
          style={{
            background: "rgba(239, 68, 68, 0.15)",
            color: "#fca5a5",
            border: "1px solid rgba(239, 68, 68, 0.3)",
          }}
        >
          <div className="font-semibold mb-1">{t("settings.shortcuts.errorTitle")}</div>
          <div>{error}</div>
        </div>
      )}
    </div>
  );
}

import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Island from "./components/Island";
import SettingsWindow from "./components/SettingsWindow";
import ClipPreviewWindow from "./components/clipboard/ClipPreviewWindow";
import { IslandErrorBoundary } from "./components/IslandErrorBoundary";
import { useSettings, settingsReady } from "./stores/settings";
import { useScheduleStore } from "./stores/schedule";
import { useClearedNotifications } from "./stores/notificationCleared";
import { onIslandsSync } from "./services/islands";
import { configureClipboard } from "./services/clipboard";
import { installGlobalErrorCapture } from "./services/appLog";
import type { Settings } from "./types";

// 尽早挂全局错误捕获：此时岛上还没有任何 UI，但 React 渲染期的错误也能被记下来。
installGlobalErrorCapture();

/**
 * 当前窗口的 label。
 *
 * 主窗口（岛）是 `"main"`，独立设置窗口是 `"settings"`（由 Rust 的
 * `open_settings_window` 创建，见 src-tauri/src/lib.rs）。
 * 两个窗口加载的是同一份前端，靠 label 决定挂哪棵树 —— 这样不用拆第二份
 * Vite 入口，设置分区组件也只有一套。
 *
 * `getCurrentWindow()` 在纯浏览器（非 Tauri）里会抛，兜底成 "main"。
 */
function currentWindowLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return "main";
  }
}

/**
 * 让 HTTP 回环桥跟随设置自动启停。
 *
 * 为什么放在这里而不是设置页：桥是「后台常驻服务」，但之前唯一调用
 * `set_http_bridge` 的地方是设置窗口里的开关卡片 —— 于是**重启应用后桥是关着的**，
 * 只有用户再打开一次设置窗口才会起来（表现就是「昨天还好用的推送今天没反应」）。
 * 放到 App 上，主窗口一挂载就按磁盘里的设置把桥拉起来。
 *
 * 用 `enabled:port` 做键去重：设置里任何其它字段变化都会触发订阅，
 * 但只有这两项变了才真的调用（Rust 侧 set_http_bridge 也有幂等判断，双保险）。
 */
function useHttpBridgeSync() {
  useEffect(() => {
    let cancelled = false;
    // 上一次真正下发过的配置（空串 = 还没同步过）
    let applied = "";

    const apply = () => {
      if (cancelled) return;
      const { httpBridgeEnabled, httpBridgePort } = useSettings.getState().settings;
      const key = `${httpBridgeEnabled}:${httpBridgePort}`;
      if (key === applied) return;
      applied = key;
      void invoke("set_http_bridge", { enabled: httpBridgeEnabled, port: httpBridgePort }).catch(
        (e) => {
          // 起来失败不重试：状态会显示在设置卡片上，用户能自己看到
          console.error("set_http_bridge failed:", e);
        }
      );
    };

    // 设置恢复完成后再同步（首次渲染还是 DEFAULT_SETTINGS，桥默认关着）
    void settingsReady.then(apply);
    const unsubscribe = useSettings.subscribe(apply);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}

/**
 * 让岛跟着设置窗口的改动实时变化。
 *
 * 岛和设置窗口是两个 webview、两份 zustand store：设置窗口改一个值，岛如果不监听
 * 就完全没反应（用户原话：「窗口里改设置岛中无任何反应」）。设置窗口的 store 每次改动
 * 都会 `emit("settings://preview", 全量设置)`，这里收到后直接覆盖本地 state。
 *
 * 注意这里**只改内存**：写盘与否由发送方决定（草稿模式下不写），
 * 所以「立即应用但不保存」天然成立。
 */
function useSettingsPreviewSync() {
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<Settings>("settings://preview", (event) => {
      if (!event.payload || typeof event.payload !== "object") return;
      useSettings.setState({ settings: event.payload });
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* 非 Tauri 环境忽略 */
      });
    return () => unlisten?.();
  }, []);
}

/**
 * 让聊天来源（飞书 / 微信）跟随设置自动启停。
 *
 * 和 HTTP 桥同一种形态：开关存在设置里，但监听线程是 Rust 侧的常驻后台 ——
 * 只有前端把设置下发过去它才知道该不该干活。这里在岛挂载时按磁盘里的设置推一次，
 * 之后任何设置变化（包括设置窗口的实时预览）都会重新推。
 *
 * 用 `飞书:微信` 做键去重，避免无关设置项变化时反复 invoke。
 */
function useChatWatchSync() {
  useEffect(() => {
    let cancelled = false;
    let applied = "";

    const apply = () => {
      if (cancelled) return;
      const { notifyFeishu, notifyWeChat } = useSettings.getState().settings;
      const key = `${notifyFeishu}:${notifyWeChat}`;
      if (key === applied) return;
      applied = key;

      for (const [kind, enabled] of [
        ["feishu", notifyFeishu],
        ["wechat", notifyWeChat],
      ] as const) {
        void invoke("set_chat_watch", { kind, enabled }).catch((e) => {
          console.error(`set_chat_watch(${kind}) failed:`, e);
        });
      }
    };

    void settingsReady.then(apply);
    const unsubscribe = useSettings.subscribe(apply);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}

/**
 * 让剪贴板采集跟随设置。
 *
 * 同一形态：采集线程是 Rust 侧的常驻后台，`Config` 默认**关闭**，
 * 只有前端把设置下发过去它才知道该不该记。这里在岛挂载时按磁盘设置推一次，
 * 之后任何相关设置变化（含设置窗口的实时预览）都会重新推。
 *
 * 虽然每个岛都会跑这个 hook，但推的是同一份配置、且按下发的键去重，
 * 重复 invoke 只会互相覆盖成同一个值，没有副作用。
 */
function useClipboardSync() {
  useEffect(() => {
    let cancelled = false;
    let applied = "";

    const apply = () => {
      if (cancelled) return;
      const s = useSettings.getState().settings;
      const key = [
        s.clipboardEnabled,
        s.clipboardCaptureFiles,
        s.clipboardCaptureRichText,
        s.clipboardDedupe,
        s.clipboardMergeDuplicates,
        s.clipboardPersistent,
        s.clipboardMaxEntries,
        s.clipboardDeleteAfterPaste,
        s.clipboardPinAfterPaste,
        s.clipboardIgnorePasswordManagers,
        s.clipboardExcludeApps.join("\u0000"),
        // Win+V 抢键开关也走这条通道：Rust 的钩子回调每次按键都读配置，所以改完立刻生效
        s.clipboardWinVShortcut,
        s.clipboardCtrlSpaceShortcut,
        s.clipboardHookAccelerator,
      ].join("|");
      if (key === applied) return;
      applied = key;
      void configureClipboard(s);
    };

    void settingsReady.then(apply);
    const unsubscribe = useSettings.subscribe(apply);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}

/**
 * 让「写入本地日志」跟随设置。
 *
 * 和上面两个 hook 同一形态：开关的真源是设置，但真正落盘与否是 Rust 侧的
 * 一个原子标志。如果只在「开发者」页里推，用户关掉后重启应用会先按默认值
 * 写一堆日志，直到他再打开那一页 —— 所以挂载时就按磁盘设置推一次。
 */
function useLogPersistSync() {
  useEffect(() => {
    let cancelled = false;
    let applied: string | null = null;

    const apply = () => {
      if (cancelled) return;
      const { logEnabled, logToFile, logMode } = useSettings.getState().settings;
      const key = `${logEnabled}|${logToFile}|${logMode}`;
      if (applied === key) return;
      applied = key;
      // 总开关先下发：关掉之后下面两条也就不用记了
      void invoke("app_log_set_enabled", { enabled: logEnabled }).catch(() => {
        /* 日志开关失败不值得打扰用户 */
      });
      void invoke("app_log_set_persist", { enabled: logToFile }).catch(() => {
        /* 日志开关失败不值得打扰用户 */
      });
      // 写入方式只写标记文件、下次启动生效；这里顺带推一次，避免重启后仍是旧值。
      void invoke("app_log_set_mode", { mode: logMode }).catch(() => {});
    };

    void settingsReady.then(apply);
    const unsubscribe = useSettings.subscribe(apply);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}

/**
 * 让内存监控跟随设置。
 *
 * 真源是设置，真正在采样的是 Rust 侧的后台线程。挂载时按磁盘设置推一次，
 * 否则用户上次开了采样、这次启动会被默认值（关）覆盖。
 */
function useMemWatchSync() {
  useEffect(() => {
    let cancelled = false;
    let applied: string | null = null;

    const apply = () => {
      if (cancelled) return;
      const {
        memoryMonitorEnabled,
        memoryMonitorToFile,
        memoryMonitorMode,
        memoryMonitorIntervalMs,
      } = useSettings.getState().settings;
      const key = `${memoryMonitorEnabled}|${memoryMonitorToFile}|${memoryMonitorMode}|${memoryMonitorIntervalMs}`;
      if (applied === key) return;
      applied = key;
      void invoke("memwatch_apply", {
        enabled: memoryMonitorEnabled,
        toFile: memoryMonitorToFile,
        mode: memoryMonitorMode,
        intervalMs: memoryMonitorIntervalMs,
      }).catch(() => {
        /* 采样开关失败不值得打扰用户 */
      });
    };

    void settingsReady.then(apply);
    const unsubscribe = useSettings.subscribe(apply);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}

/**
 * 多显示器多选：把选中的显示器同步给 Rust，由它增删镜像岛窗口。
 *
 * 岛窗口和设置窗口都会执行 —— 幂等，谁先拿到设置谁先补窗口，不会重复创建。
 * 不选任何显示器（或关掉多选）= 只有 main 一块，沿用旧行为。
 */
function useIslandWindowsSync() {
  useEffect(() => {
    // 镜像岛（island-1…）只消费窗口分配结果，不负责增删窗口：
    // 它们自己的 store 在设置加载完成前是默认值（monitorKeys 空），
    // 一旦参与 sync 就会把刚建好的窗口又关掉。
    if (currentWindowLabel().startsWith("island-")) return;
    let cancelled = false;
    let applied: string | null = null;

    const apply = () => {
      if (cancelled) return;
      const { multiMonitor, monitorKeys, primaryMonitorKey } = useSettings.getState().settings;
      const selected = multiMonitor ? monitorKeys ?? [] : [];
      // 主岛指定的显示器排到第一位（index 0 = main），其余保持用户勾选顺序。
      // 指定了却没勾选它时自动补进去，否则主岛根本不存在于列表里。
      let keys = selected;
      if (multiMonitor && primaryMonitorKey) {
        const rest = selected.filter((k) => k !== primaryMonitorKey);
        keys = [primaryMonitorKey, ...rest];
      }
      const key = keys.join("|");
      if (applied === key) return;
      applied = key;
      void invoke("sync_island_windows", { keys }).catch((e) => {
        console.error("sync_island_windows failed:", e);
      });
    };

    void settingsReady.then(apply);
    const unsubscribe = useSettings.subscribe(apply);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}

/**
 * 跨窗口状态同步：日程改动 / 通知清空由发起窗口广播，别的窗口套用。
 *
 * 挂在 `App()` 最外层（设置窗口、主岛、镜像岛都跑）：日程在设置页日历里改，
 * 提醒调度却跑在岛里；通知清空可能发生在任意一块岛的历史页。
 */
function useIslandsSyncBridge() {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void onIslandsSync((event) => {
      if (event.topic === "schedule") {
        try {
          const raw = JSON.parse(event.payload) as Record<string, unknown>[];
          if (Array.isArray(raw)) useScheduleStore.getState().applyRemote(raw);
        } catch {
          /* 载荷坏了就忽略，下一次改动会重发 */
        }
        return;
      }
      if (event.topic === "notifications-cleared") {
        const ids = event.payload
          .split(",")
          .map((part) => Number(part.trim()))
          .filter((id) => Number.isFinite(id));
        useClearedNotifications.getState().applyRemote(ids);
      }
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        /* 事件系统不可用：退化为各窗口自行读盘/各自清空，不影响其它功能 */
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}

export default function App() {
  useIslandWindowsSync();
  useIslandsSyncBridge();
  // 设置窗口与岛是同一份 bundle：按 label 分流，岛的那棵挂 HTTP 桥同步
  if (currentWindowLabel() === "settings") return <SettingsWindow />;
  // 悬停预览窗：只画一段文本，不挂任何岛/设置逻辑。
  if (currentWindowLabel() === "clip-preview") return <ClipPreviewWindow />;
  return <IslandRoot />;
}

function IslandRoot() {
  useHttpBridgeSync();
  useChatWatchSync();
  useSettingsPreviewSync();
  useLogPersistSync();
  useMemWatchSync();
  useClipboardSync();
  // 兜住渲染期异常：岛是常驻悬浮窗，静默卸载 = 用户眼里「岛凭空消失」且无法自救
  return (
    <IslandErrorBoundary>
      <Island />
    </IslandErrorBoundary>
  );
}

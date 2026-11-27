import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import Island from "./components/Island";
import { IslandErrorBoundary } from "./components/IslandErrorBoundary";
import { useSettings, settingsReady } from "./stores/settings";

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

export default function App() {
  useHttpBridgeSync();
  // 兜住渲染期异常：岛是常驻悬浮窗，静默卸载 = 用户眼里「岛凭空消失」且无法自救
  return (
    <IslandErrorBoundary>
      <Island />
    </IslandErrorBoundary>
  );
}

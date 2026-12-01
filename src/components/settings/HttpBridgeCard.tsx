import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../languages";
import { useSettings } from "../../stores/settings";
import { BTN_STYLE } from "./styles";

/**
 * HTTP 回环桥。
 *
 * 外部程序 POST 到 `http://127.0.0.1:<port>/tauriisland/notify` 推一条通知进岛。
 * 放在「外部链接」页：它和歌词 / Now Playing / Stage 一样，是给本机第三方程序用的接口。
 *
 * token 语义（2026-12 起）：
 *  - 持久化在 `%LOCALAPPDATA%\Tauriisland\bridge-token.txt`，**启动不再轮换**，
 *    外部程序配置一次就能长期用；
 *  - 点「重新生成」只换 token，不重启监听 —— 重启会清空内存里还没读走的桥接通知。
 */

interface BridgeStatus {
  running: boolean;
  port: number;
  endpoint: string;
  token: string;
  item_count: number;
}

function ToggleRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3 py-1">
      <div className="min-w-0">
        <div className="text-[11px] opacity-80">{label}</div>
        {hint && <div className="text-[10px] opacity-45 leading-relaxed mt-0.5">{hint}</div>}
      </div>
      <div
        className={`switch shrink-0${value ? " active" : ""}`}
        onClick={() => onChange(!value)}
      />
    </div>
  );
}

/** 只展示首 6 + 尾 4，够用户认出「还是那个 token」，又不把整串摊在屏幕上。 */
function maskToken(token: string): string {
  if (!token) return "";
  if (token.length <= 12) return token;
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

export default function HttpBridgeCard() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();
  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshStatus = async () => {
    try {
      const s = await invoke<BridgeStatus>("bridge_status");
      setStatus(s);
    } catch {
      setStatus(null);
    }
  };

  useEffect(() => {
    void refreshStatus();
  }, [settings.httpBridgeEnabled]);

  const handleToggle = async (enabled: boolean) => {
    updateSettings({ httpBridgeEnabled: enabled });
    try {
      await invoke("set_http_bridge", { enabled, port: settings.httpBridgePort });
      await refreshStatus();
    } catch (e) {
      console.error("set_http_bridge failed:", e);
    }
  };

  const flash = (text: string) => {
    setHint(text);
    setTimeout(() => setHint(null), 2000);
  };

  const endpoint = `${
    status?.running ? status.endpoint : `http://127.0.0.1:${settings.httpBridgePort}`
  }/tauriisland/notify`;

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flash(t("settings.external.bridgeCopied"));
    } catch {
      // 剪贴板被拒时静默：地址还显示在屏幕上，用户可手动选
    }
  };

  const handleRegenerate = async () => {
    if (busy) return;
    if (!window.confirm(t("settings.external.bridgeRegenerateConfirm"))) return;
    setBusy(true);
    try {
      const s = await invoke<BridgeStatus>("regenerate_bridge_token");
      setStatus(s);
      flash(t("settings.external.bridgeRegenerated"));
    } catch (e) {
      console.error("regenerate_bridge_token failed:", e);
      flash(String(e));
    } finally {
      setBusy(false);
    }
  };

  const row = "flex items-center justify-between gap-3 text-[11px]";
  const key = "opacity-60 shrink-0";
  const mono = "tabular-nums font-mono text-[10px] break-all text-right";

  return (
    <div
      data-settings-section
      data-label={t("settings.external.bridgeTitle")}
      className="rounded-lg p-4 space-y-3"
      style={{ background: "var(--surface-1)" }}
    >
      <span className="text-[12px] font-medium">{t("settings.external.bridgeTitle")}</span>
      <ToggleRow
        label={t("settings.external.bridgeLabel")}
        hint={t("settings.external.bridgeHint")}
        value={settings.httpBridgeEnabled}
        onChange={(v) => void handleToggle(v)}
      />

      {settings.httpBridgeEnabled && status && (
        <div className="space-y-3 pt-2">
          <div className={row}>
            <span className={key}>{t("settings.external.bridgeEndpoint")}</span>
            <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
              <span className={mono}>{endpoint}</span>
              <button
                type="button"
                className="shrink-0"
                style={BTN_STYLE}
                onClick={() => void handleCopy(endpoint)}
              >
                {t("settings.external.bridgeCopyEndpoint")}
              </button>
            </div>
          </div>

          <div className={row}>
            <span className={key}>{t("settings.external.bridgeToken")}</span>
            {status.running ? (
              <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
                <span className={mono}>{maskToken(status.token)}</span>
                <button
                  type="button"
                  className="shrink-0"
                  style={BTN_STYLE}
                  onClick={() => void handleCopy(status.token)}
                >
                  {t("settings.external.bridgeCopyToken")}
                </button>
                <button
                  type="button"
                  className="shrink-0"
                  style={{ ...BTN_STYLE, opacity: busy ? 0.5 : 1 }}
                  disabled={busy}
                  onClick={() => void handleRegenerate()}
                >
                  {t("settings.external.bridgeRegenerate")}
                </button>
              </div>
            ) : (
              <span className="text-[10px] opacity-45">
                {t("settings.external.bridgeNoToken")}
              </span>
            )}
          </div>

          {status.running && (
            <div className="text-[10px] opacity-45 leading-relaxed">
              {t("settings.external.bridgeRunning", { count: status.item_count })}
            </div>
          )}
        </div>
      )}

      {hint && <div className="text-[10px] text-[#4ade80]">{hint}</div>}
    </div>
  );
}

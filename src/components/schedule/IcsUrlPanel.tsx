/**
 * 「导入日程」对话框（日程页顶栏入口）：两种来源共用一套外壳。
 *
 * - .ics 链接：一次 GET 拿整份日历；
 * - CalDAV：先 PROPFIND 发现日历集合，再 REPORT 取事件（服务器地址 + 账号密码）。
 *
 * 这里只做「拿到一段 iCalendar 文本并交给预览」，解析/落盘/订阅仍然只有一份实现。
 * 订阅的增删与同步在 设置 → 内容源，日程页这块面板只有 530×280，塞不下列表。
 *
 * 配色一律走主题变量（`--popover-bg` / `--input-bg` / `--surface-1` / `--island-border`），
 * 深色与浅色两套主题都能用；不要在这里写死深色 rgba。
 */
import { useState } from "react";
import { useI18n } from "../../languages";
import { pullCalDavSubscription, pullIcsSubscription, type IcsPullFailure, type IcsPullOk } from "../../services/icsSync";
import { normalizeIcsUrl } from "../../services/icsUrl";
import { discoverCalendars, encryptPassword, type CalDavAuth, type CalDavCalendar, type CalDavFailure } from "../../services/caldav";

export interface IcsImportIntent {
  kind: "ics" | "caldav";
  auth: CalDavAuth | null;
  name: string;
  autoSync: boolean;
}

function pullFailureText(
  t: (key: string, params?: Record<string, string | number>) => string,
  failure: IcsPullFailure | CalDavFailure
): string {
  switch (failure.kind) {
    case "bad-url":
      return t("schedule.url.err.badUrl");
    case "timeout":
      return t("schedule.url.err.timeout");
    case "http":
      return t("schedule.url.err.http", { status: failure.status });
    case "network":
      return t("schedule.url.err.network");
    case "not-ics":
      return t("schedule.url.err.notIcs");
    case "empty":
      return t("schedule.url.err.empty");
    case "unauthorized":
      return t("schedule.url.err.unauthorized");
    case "not-caldav":
      return t("schedule.url.err.notCaldav");
    case "credentials":
      return t("schedule.url.err.credentials");
    default:
      return t("schedule.url.err.network");
  }
}

const FIELD: React.CSSProperties = {
  height: 30,
  borderRadius: 8,
  border: "1px solid var(--island-border)",
  background: "var(--input-bg, rgba(255,255,255,0.05))",
  color: "var(--island-text)",
  fontSize: 11,
  padding: "0 10px",
  outline: "none",
  width: "100%",
  minWidth: 0,
};

export default function IcsUrlPanel({
  onClose,
  onPreview,
}: {
  onClose: () => void;
  onPreview: (pull: IcsPullOk, intent: IcsImportIntent) => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"ics" | "caldav">("ics");
  const [input, setInput] = useState("");
  const [autoSync, setAutoSync] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // CalDAV：凭据 → 发现 → 选择日历 → 拉取
  const [server, setServer] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  /** 密码的 DPAPI 密文：连接成功那一刻加密一次，之后拉取/落盘都用它 */
  const [secret, setSecret] = useState("");
  const [calendars, setCalendars] = useState<CalDavCalendar[] | null>(null);
  const [selected, setSelected] = useState<string>("");

  const trimmed = input.trim();
  const urlValid = trimmed.length > 0 && normalizeIcsUrl(trimmed) !== null;
  const caldavValid =
    server.trim().length > 0 && username.trim().length > 0 && password.length > 0;

  function resetCalDav() {
    setCalendars(null);
    setSelected("");
  }

  async function pullLink() {
    const url = normalizeIcsUrl(trimmed);
    if (!url || busy) return;
    setBusy(true);
    setError(null);
    const pull = await pullIcsSubscription({ url, previousUids: [] });
    setBusy(false);
    if (!pull.ok) {
      setError(pullFailureText(t, pull.failure));
      return;
    }
    onPreview(pull, { kind: "ics", auth: null, name: pull.name, autoSync });
  }

  async function connectCalDav() {
    if (!caldavValid || busy) return;
    setBusy(true);
    setError(null);
    setCalendars(null);
    setSecret("");
    let auth: CalDavAuth;
    try {
      // 明文只活到这一行：落盘、重同步、后续请求都只带密文
      const encrypted = await encryptPassword(password);
      setSecret(encrypted);
      auth = { username: username.trim(), secret: encrypted };
    } catch {
      setBusy(false);
      setError(t("schedule.url.err.credentials"));
      return;
    }
    const result = await discoverCalendars({ serverUrl: server.trim(), auth });
    setBusy(false);
    if (!result.ok) {
      setError(pullFailureText(t, result.failure));
      return;
    }
    setCalendars(result.calendars);
    setSelected(result.calendars[0]?.url ?? "");
  }

  async function importCalDav() {
    const calendar = calendars?.find((item) => item.url === selected);
    if (!calendar || busy) return;
    setBusy(true);
    setError(null);
    let encrypted = secret;
    if (!encrypted) {
      try {
        encrypted = await encryptPassword(password);
        setSecret(encrypted);
      } catch {
        setBusy(false);
        setError(t("schedule.url.err.credentials"));
        return;
      }
    }
    const auth: CalDavAuth = { username: username.trim(), secret: encrypted };
    const pull = await pullCalDavSubscription({
      url: calendar.url,
      auth,
      previousUids: [],
      name: calendar.name,
    });
    setBusy(false);
    if (!pull.ok) {
      setError(pullFailureText(t, pull.failure));
      return;
    }
    onPreview(pull, { kind: "caldav", auth, name: calendar.name || pull.name, autoSync });
  }

  const primaryEnabled =
    mode === "ics" ? urlValid : calendars === null ? caldavValid : selected !== "";
  const primaryLabel =
    mode === "ics"
      ? busy
        ? t("schedule.url.working")
        : t("schedule.url.pull")
      : calendars
        ? busy
          ? t("schedule.url.working")
          : t("schedule.url.import")
        : busy
          ? t("schedule.url.connecting")
          : t("schedule.url.connect");

  return (
    <div
      className="absolute inset-0 flex items-center justify-center"
      style={{
        background: "rgba(0,0,0,0.42)",
        backdropFilter: "blur(2px)",
        zIndex: 26,
        padding: 12,
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="overlay-pop flex flex-col"
        style={{
          width: 340,
          maxWidth: "100%",
          // 岛的展开态最多 320 高：把对话框限制在可视区内，正文自己滚，底部按钮永远可见
          maxHeight: "calc(100% - 8px)",
          overflow: "hidden",
          gap: 10,
          padding: 16,
          borderRadius: 14,
          background: "var(--popover-bg, var(--island-bg))",
          border: "1px solid var(--island-border)",
          boxShadow: "var(--popover-shadow, 0 18px 48px rgba(0,0,0,0.5))",
          color: "var(--island-text)",
        }}
      >
        {/* 标题行 */}
        <div className="flex items-start justify-between" style={{ gap: 10 }}>
          <div className="flex flex-col" style={{ gap: 3 }}>
            <span className="text-[12.5px]" style={{ fontWeight: 600 }}>
              {t("schedule.url.title")}
            </span>
            <span
              className="text-[10.5px]"
              style={{ color: "var(--island-text-muted)", lineHeight: 1.45 }}
            >
              {mode === "ics" ? t("schedule.url.hint") : t("schedule.url.caldavHint")}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("schedule.cancel")}
            className="cursor-pointer flex items-center justify-center shrink-0"
            style={{
              width: 20,
              height: 20,
              borderRadius: 6,
              border: "none",
              background: "transparent",
              color: "var(--island-text-muted)",
              padding: 0,
            }}
          >
            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
              <path d="M6 6l12 12" />
              <path d="M18 6L6 18" />
            </svg>
          </button>
        </div>

        {/* 来源切换：链接 / CalDAV */}
        <div
          className="flex"
          style={{ gap: 2, padding: 3, borderRadius: 9, background: "var(--surface-1)" }}
        >
          {(
            [
              { key: "ics", label: t("schedule.url.modeLink") },
              { key: "caldav", label: t("schedule.url.modeCalDav") },
            ] as const
          ).map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => {
                setMode(tab.key);
                setError(null);
              }}
              className="flex-1 cursor-pointer text-[11px]"
              style={{
                height: 24,
                borderRadius: 7,
                border: "none",
                background:
                  mode === tab.key ? "var(--popover-bg, var(--island-bg))" : "transparent",
                color:
                  mode === tab.key ? "var(--island-text)" : "var(--island-text-muted)",
                fontWeight: mode === tab.key ? 600 : 400,
                boxShadow:
                  mode === tab.key ? "0 1px 3px rgba(0,0,0,0.16)" : "none",
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* 正文可滚：CalDAV 模式字段多，岛高最多 320 */}
        <div
          className="flex flex-col"
          style={{ gap: 10, overflowY: "auto", minHeight: 0, paddingRight: 2 }}
        >
        {mode === "ics" ? (
          <input
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") void pullLink();
            }}
            placeholder={t("schedule.url.placeholder")}
            spellCheck={false}
            style={{
              ...FIELD,
              borderColor: error && mode === "ics" ? "rgba(224,163,62,0.6)" : "var(--island-border)",
            }}
          />
        ) : (
          <div className="flex flex-col" style={{ gap: 6 }}>
            <input
              value={server}
              onChange={(e) => {
                setServer(e.target.value);
                resetCalDav();
                if (error) setError(null);
              }}
              placeholder={t("schedule.url.serverPlaceholder")}
              spellCheck={false}
              style={FIELD}
            />
            <div className="flex" style={{ gap: 6 }}>
              <input
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  resetCalDav();
                  if (error) setError(null);
                }}
                placeholder={t("schedule.url.usernamePlaceholder")}
                spellCheck={false}
                style={FIELD}
              />
              <input
                value={password}
                type="password"
                onChange={(e) => {
                  setPassword(e.target.value);
                  resetCalDav();
                  if (error) setError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void (calendars ? importCalDav() : connectCalDav());
                }}
                placeholder={t("schedule.url.passwordPlaceholder")}
                style={FIELD}
              />
            </div>
            {calendars && calendars.length > 0 && (
              <select
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
                className="cursor-pointer"
                style={{ ...FIELD, padding: "0 6px" }}
              >
                {calendars.map((calendar) => (
                  <option key={calendar.url} value={calendar.url}>
                    {calendar.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        {error && (
          <span
            className="text-[10.5px]"
            style={{ color: "#E0A33E", lineHeight: 1.45, marginTop: -2 }}
          >
            {error}
          </span>
        )}

        {/* 自动重拉：一个开关行，和设置页的开关同一种视觉 */}
        <button
          type="button"
          onClick={() => setAutoSync((prev) => !prev)}
          className="flex items-center justify-between cursor-pointer w-full text-left"
          style={{
            gap: 10,
            padding: "9px 10px",
            borderRadius: 9,
            border: "1px solid var(--island-border)",
            background: "var(--surface-1)",
            color: "var(--island-text)",
          }}
        >
          <span className="flex flex-col" style={{ gap: 2 }}>
            <span className="text-[11px]">{t("schedule.url.autoSync")}</span>
            <span
              className="text-[9.5px]"
              style={{ color: "var(--island-text-muted)", opacity: 0.75 }}
            >
              {t("schedule.url.autoSyncHint")}
            </span>
          </span>
          <span
            className={`switch shrink-0${autoSync ? " active" : ""}`}
            style={{ display: "block" }}
            aria-hidden
          />
        </button>
        </div>

        {/* 底部固定：主按钮 + 取消，始终在可视区内 */}
        <div className="flex items-center" style={{ gap: 8, flexShrink: 0 }}>
          <button
            type="button"
            disabled={!primaryEnabled || busy}
            onClick={() =>
              void (mode === "ics" ? pullLink() : calendars ? importCalDav() : connectCalDav())
            }
            className="cursor-pointer"
            style={{
              height: 30,
              padding: "0 14px",
              borderRadius: 8,
              border: "none",
              background: primaryEnabled && !busy ? "#0A84FF" : "var(--surface-2)",
              color: primaryEnabled && !busy ? "#ffffff" : "var(--island-text-muted)",
              fontSize: 11,
              fontWeight: 600,
              flex: 1,
            }}
          >
            {primaryLabel}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer shrink-0"
            style={{
              height: 30,
              padding: "0 12px",
              borderRadius: 8,
              border: "1px solid var(--island-border)",
              background: "transparent",
              color: "var(--island-text)",
              fontSize: 10.5,
            }}
          >
            {t("schedule.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 设置 → 内容源 → 日程订阅。
 *
 * 订阅的增删改与同步都放在设置里，日程页只留「粘链接 → 预览 → 导入」这一步：
 * 日程页是一块只有 530×280 的岛面板，塞不下列表 + 操作 + 确认，
 * 而内容源页本来就是「这个应用从哪里取内容」的归宿。
 */
import { useEffect, useState } from "react";
import { useI18n } from "../../languages";
import { useIcsSubsStore, type IcsSubscription } from "../../stores/icsSubs";
import { useScheduleStore } from "../../stores/schedule";
import { applyIcsPull, pullCalDavSubscription, pullIcsSubscription } from "../../services/icsSync";
import { BTN_STYLE } from "./styles";
import Section from "./Section";

function formatLastSync(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function ScheduleSubscriptions() {
  const { t } = useI18n();
  const subs = useIcsSubsStore((s) => s.subs);
  const loaded = useIcsSubsStore((s) => s.loaded);
  const load = useIcsSubsStore((s) => s.load);
  const updateSub = useIcsSubsStore((s) => s.update);
  const removeSub = useIcsSubsStore((s) => s.remove);
  const markSynced = useIcsSubsStore((s) => s.markSynced);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<IcsSubscription | null>(null);
  const [alsoEvents, setAlsoEvents] = useState(false);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), 3200);
    return () => window.clearTimeout(timer);
  }, [note]);

  async function handleSync(sub: IcsSubscription) {
    if (busyId) return;
    setBusyId(sub.id);
    setNote(null);
    const pull =
      sub.kind === "caldav" && sub.auth
        ? await pullCalDavSubscription({
            url: sub.url,
            auth: sub.auth,
            previousUids: sub.uids,
            name: sub.name,
          })
        : await pullIcsSubscription({ url: sub.url, previousUids: sub.uids, name: sub.name });
    setBusyId(null);
    if (!pull.ok) {
      setNote(t("settings.content.subsSyncFailed"));
      return;
    }
    const result = applyIcsPull(pull);
    markSynced(sub.id, pull.uids, pull.name);
    setNote(
      t("settings.content.subsSyncDone", {
        added: result.added,
        updated: result.updated,
        removed: result.removed,
      })
    );
  }

  function askDelete(sub: IcsSubscription) {
    setAlsoEvents(false);
    setPendingDelete(sub);
  }

  function confirmDelete() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    removeSub(target.id);
    const removed = alsoEvents ? useScheduleStore.getState().removeImportedByUid(target.uids) : 0;
    setPendingDelete(null);
    setNote(
      alsoEvents
        ? t("settings.content.subsDeletedWithEvents", { count: removed })
        : t("settings.content.subsDeleted")
    );
  }

  return (
    <Section card label={t("settings.content.scheduleSubs")}>
      <div className="text-[11px] leading-relaxed" style={{ opacity: 0.5 }}>
        {t("settings.content.subsHint")}
      </div>

      {subs.length === 0 ? (
        <div
          className="text-[11px] leading-relaxed rounded-md px-3 py-2.5"
          style={{ background: "var(--surface-2)", opacity: 0.6 }}
        >
          {t("settings.content.subsEmpty")}
        </div>
      ) : (
        <div className="flex flex-col">
          {subs.map((sub, index) => {
            const last = formatLastSync(sub.lastSyncAt);
            return (
              <div
                key={sub.id}
                className="flex items-start"
                style={{
                  gap: 12,
                  padding: "10px 0",
                  borderTop: index === 0 ? "none" : "1px solid var(--island-border)",
                }}
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center" style={{ gap: 6 }}>
                    <span className="text-[12px] font-medium truncate">{sub.name}</span>
                    {sub.kind === "caldav" && (
                      <span
                        className="shrink-0 text-[9.5px] rounded"
                        style={{
                          padding: "0 4px",
                          lineHeight: "14px",
                          color: "var(--island-text-muted)",
                          border: "1px solid var(--island-border)",
                        }}
                      >
                        {t("settings.content.subsCalDavTag")}
                      </span>
                    )}
                    {sub.autoSync && (
                      <span
                        className="shrink-0 text-[9.5px] rounded"
                        style={{
                          padding: "0 4px",
                          lineHeight: "14px",
                          color: "var(--island-text-muted)",
                          border: "1px solid var(--island-border)",
                        }}
                      >
                        {t("settings.content.subsAutoTag")}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] truncate" style={{ opacity: 0.45 }}>
                    {sub.url}
                  </div>
                  <div className="text-[11px]" style={{ opacity: 0.5, marginTop: 1 }}>
                    {last
                      ? t("settings.content.subsLastSync", { time: last })
                      : t("settings.content.subsNever")}
                    {" · "}
                    {t("settings.content.subsEvents", { count: sub.uids.length })}
                  </div>
                </div>
                <div className="flex items-center shrink-0" style={{ gap: 6 }}>
                  <button
                    type="button"
                    onClick={() => updateSub(sub.id, { autoSync: !sub.autoSync })}
                    className="text-[11px] cursor-pointer"
                    style={{
                      ...BTN_STYLE,
                      padding: "6px 9px",
                      background: sub.autoSync ? "var(--accent-soft, rgba(37,99,235,0.14))" : "var(--surface-2)",
                    }}
                  >
                    {t("settings.content.subsAuto")}
                  </button>
                  <button
                    type="button"
                    disabled={busyId !== null}
                    onClick={() => void handleSync(sub)}
                    className="text-[11px] cursor-pointer disabled:opacity-40"
                    style={{ ...BTN_STYLE, padding: "6px 9px" }}
                  >
                    {busyId === sub.id ? t("settings.content.subsSyncing") : t("settings.content.subsSync")}
                  </button>
                  <button
                    type="button"
                    onClick={() => askDelete(sub)}
                    className="text-[11px] cursor-pointer"
                    style={{
                      ...BTN_STYLE,
                      padding: "6px 9px",
                      color: "var(--danger, #D24545)",
                      borderColor: "var(--danger-border, rgba(210,69,69,0.35))",
                    }}
                  >
                    {t("settings.content.subsDelete")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {note && (
        <div className="text-[11px]" style={{ opacity: 0.7 }}>
          {note}
        </div>
      )}

      {pendingDelete && (
        <div
          className="fixed inset-0 flex items-center justify-center"
          style={{ zIndex: 40, background: "rgba(0,0,0,0.42)", backdropFilter: "blur(2px)" }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPendingDelete(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            style={{
              width: 340,
              padding: 18,
              borderRadius: 14,
              background: "var(--popover-bg, #fff)",
              color: "var(--island-text, inherit)",
              border: "1px solid var(--island-border, var(--border, rgba(0,0,0,0.10)))",
              boxShadow: "var(--popover-shadow, 0 18px 48px rgba(0,0,0,0.45))",
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {t("settings.content.subsDeleteTitle")}
            </div>
            <div style={{ marginTop: 8, fontSize: 11.5, lineHeight: 1.6, opacity: 0.75 }}>
              {t("settings.content.subsDeleteBody", { name: pendingDelete.name })}
            </div>
            <label
              className="flex items-center cursor-pointer"
              style={{ marginTop: 10, gap: 7, fontSize: 11.5 }}
            >
              <input
                type="checkbox"
                checked={alsoEvents}
                onChange={(e) => setAlsoEvents(e.target.checked)}
                style={{ accentColor: "var(--accent, #2563EB)" }}
              />
              <span style={{ opacity: 0.8 }}>
                {t("settings.content.subsDeleteAlso")}
              </span>
            </label>
            <div className="flex items-center justify-end" style={{ marginTop: 16, gap: 8 }}>
              <button
                type="button"
                className="px-3 py-1 rounded-md text-[11px]"
                style={{ background: "var(--surface-2)" }}
                onClick={() => setPendingDelete(null)}
              >
                {t("settings.content.subsDeleteCancel")}
              </button>
              <button
                type="button"
                className="px-3 py-1 rounded-md text-[11px]"
                style={{ background: "var(--danger, #D24545)", color: "#fff" }}
                onClick={confirmDelete}
              >
                {t("settings.content.subsDeleteConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}

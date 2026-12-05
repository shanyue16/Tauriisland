import { useMemo, useRef, useState } from "react";
import Dropdown from "./Dropdown";
import { MAX_CUSTOM_SOUND_ITEMS, useSettings } from "../../stores/settings";
import { toMeta, useCustomSounds } from "../../stores/customSounds";
import { useI18n } from "../../languages";
import {
  ALARM_SOUNDS,
  NOTIFICATION_SOUNDS,
  newCustomSoundId,
  previewSound,
  previewSoundSrc,
  readSoundFile,
  type SoundKind,
  type SoundOption,
} from "../../services/audio";
import type { CustomSound, Settings } from "../../types";

const ADD_SOUND = "#add-custom";

/**
 * 音效选择器（通知音 / 闹钟音 / 剪贴板提示音共用）。
 *
 * 取值四态：`none` / 内置音 id / 自定义音效库里某条的 id / `ADD_SOUND`（触发上传）。
 * 剪贴板用同一套素材与交互，只是选择独立存在 `clipboardSound` 里。
 */
export default function SoundPicker({ kind }: { kind: SoundKind }) {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [note, setNote] = useState<string | null>(null);

  // 音频本体在 sounds.json（store 里带 data），settings 里只有元数据
  const sounds = useCustomSounds((s) => s.sounds);
  const addSound = useCustomSounds((s) => s.add);
  const dropSound = useCustomSounds((s) => s.remove);

  const isAlarm = kind === "alarm";
  const isClipboard = kind === "clipboard";
  const list: SoundOption[] = isAlarm ? ALARM_SOUNDS : NOTIFICATION_SOUNDS;
  const value = isAlarm
    ? settings.alarmSound
    : isClipboard
      ? settings.clipboardSound
      : settings.notificationSound;
  const mine = settings.customSounds.filter((s) => s.kind === kind);
  // 试听要音频本体，本体在 sounds store 里（settings 只有元数据）
  const dataById = useMemo(() => new Map(sounds.map((s) => [s.id, s.data])), [sounds]);
  /** 左栏标题：三种用途各有一个名字（剪贴板叫「提示音效」） */
  const pickerLabel = isAlarm
    ? t("settings.notification.soundAlarm")
    : isClipboard
      ? t("settings.clipboard.soundLabel")
      : t("settings.notification.soundNotify");

  const options = useMemo(
    () => [
      { key: "none", labelKey: "settings.notification.soundNone" },
      ...list.map((o) => ({ key: o.id, labelKey: `settings.notification.sound.${o.id}` })),
      ...mine.map((s) => ({ key: s.id, labelKey: `#custom:${s.id}:${s.name || s.id}` })),
      { key: ADD_SOUND, labelKey: "settings.notification.soundAddCustom" },
    ],
    [list, mine]
  );

  const label = (key: string) => {
    if (key === ADD_SOUND) return t("settings.notification.soundAddCustom");
    if (key.startsWith("#custom:")) {
      // 形如 #custom:<id>:<名字>，只取名字部分
      return key.split(":").slice(2).join(":") || t("settings.notification.soundCustomFallback");
    }
    return t(key);
  };

  /** 三种用途各存各的 key：改剪贴板提示音不会顺手改掉通知音 */
  const settingsKey = isAlarm ? "alarmSound" : isClipboard ? "clipboardSound" : "notificationSound";
  const setSound = (next: string) => updateSettings({ [settingsKey]: next });

  const handlePick = async (file: File | null) => {
    if (!file) return;
    if (settings.customSounds.length >= MAX_CUSTOM_SOUND_ITEMS) {
      setNote(t("settings.notification.soundLimit", { max: MAX_CUSTOM_SOUND_ITEMS }));
      return;
    }
    const dataUrl = await readSoundFile(file);
    if (!dataUrl) {
      setNote(t("settings.notification.soundTooLarge"));
      return;
    }
    const id = newCustomSoundId();
    const name = file.name.replace(/\.[^.]+$/, "").slice(0, 40);
    const entry: CustomSound = { id, name, kind, data: dataUrl, size: file.size };
    // 音频本体进 sounds.json，settings 只留元数据（id/名字/体积）
    addSound(entry);
    const nextMeta = [...settings.customSounds, toMeta(entry)];
    setNote(t("settings.notification.soundCustomSet", { size: `${Math.max(1, Math.round(file.size / 1024))} KB` }));
    updateSettings({ customSounds: nextMeta, [settingsKey]: id });
  };

  /** 删除一条自定义音；正被选中就回退默认音，避免"选着一个不存在的音" */
  const removeSound = (id: string) => {
    dropSound(id);
    const nextMeta = settings.customSounds.filter((s) => s.id !== id);
    const patch: Partial<Settings> = { customSounds: nextMeta };
    if (settings.notificationSound === id) patch.notificationSound = "prompt-short";
    if (settings.alarmSound === id) patch.alarmSound = "clock-ringing";
    if (settings.clipboardSound === id) patch.clipboardSound = "prompt-short";
    updateSettings(patch);
    setNote(null);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <span className="text-[11px] opacity-80 shrink-0" style={{ width: 64 }}>
          {pickerLabel}
        </span>
        <div className="flex-1 min-w-0">
          <Dropdown
            value={value}
            options={options}
            onChange={(next) => {
              if (next === ADD_SOUND) {
                inputRef.current?.click();
                return;
              }
              setSound(next);
              setNote(null);
            }}
            t={label}
            ariaLabel={pickerLabel}
          />
        </div>
        <button
          type="button"
          onClick={() => previewSound(kind)}
          className="text-[11px] leading-none cursor-pointer shrink-0"
          style={{
            padding: "6px 9px",
            borderRadius: 7,
            border: "1px solid var(--island-border)",
            background: "var(--surface-2)",
            color: "var(--island-text)",
            whiteSpace: "nowrap",
          }}
        >
          {t("settings.notification.soundPreview")}
        </button>
      </div>

      <input
        ref={inputRef}
        type="file"
        accept="audio/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null;
          e.target.value = "";
          void handlePick(file);
        }}
      />

      {mine.length > 0 && (
        <div className="space-y-1 pl-[72px]">
          {mine.map((s) => (
            <div key={s.id} className="flex items-center gap-2">
              <span className="text-[10px] opacity-60 truncate flex-1 min-w-0">
                {s.name || t("settings.notification.soundCustomFallback")}
                {s.size > 0 && ` · ${Math.max(1, Math.round(s.size / 1024))}KB`}
              </span>
              <button
                type="button"
                onClick={() => {
                  const dataUrl = dataById.get(s.id);
                  if (dataUrl) previewSoundSrc(dataUrl);
                }}
                className="text-[10px] leading-none cursor-pointer opacity-70 hover:opacity-100 shrink-0"
                style={{ border: "none", background: "transparent", color: "var(--island-text)" }}
              >
                {t("settings.notification.soundPreview")}
              </button>
              <button
                type="button"
                onClick={() => removeSound(s.id)}
                aria-label={t("settings.notification.soundDelete")}
                className="text-[10px] leading-none cursor-pointer opacity-70 hover:opacity-100 shrink-0"
                style={{ border: "none", background: "transparent", color: "#ff6b6b" }}
              >
                {t("settings.notification.soundDelete")}
              </button>
            </div>
          ))}
        </div>
      )}

      {note && <div className="text-[10px] text-[#4ade80] pl-[72px]">{note}</div>}
    </div>
  );
}


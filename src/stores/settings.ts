import { create } from "zustand";
import { emit } from "@tauri-apps/api/event";
import {
  type Settings,
  type IslandState,
  type CustomSound,
  type CustomSoundMeta,
  DEFAULT_SETTINGS,
} from "../types";
import { useCustomSounds } from "./customSounds";
import { createDiskChannel } from "./disk";

interface SettingsStore {
  settings: Settings;
  state: IslandState;
  currentPage: number;
  setState: (s: IslandState) => void;
  setCurrentPage: (p: number) => void;
  updateSettings: (partial: Partial<Settings>) => void;
  resetSettings: () => void;
  /**
   * 设置窗口的「草稿模式」开关。
   *
   * 打开期间 `updateSettings` 只改内存（岛里立刻能看到效果），**不写盘**；
   * 用户点「保存」才落盘，点「放弃」回滚到上次落盘的样子。
   */
  previewMode: boolean;
  /** 草稿模式下是否有未保存的改动（标题栏「保存」与关窗提示都看它） */
  dirty: boolean;
  setPreviewMode: (on: boolean) => void;
  saveSettings: () => void;
  discardSettings: () => void;
}

// —— 设置持久化（tauri-plugin-store）——
// 之前设置只存在内存里，重启即丢。这里接上磁盘存储：启动时合并读出，
// 每次 updateSettings 后落盘。任何一步失败都只当"没存过"，不影响运行。
const STORE_FILE = "settings.json";
const STORE_KEY = "settings";
const disk = createDiskChannel<Settings>(STORE_FILE, STORE_KEY);

/** 落盘（合并写入，200ms 去抖，避免连续拖动滑块时频繁写文件） */
function persist(settings: Settings) {
  disk.write(settings);
}

/**
 * 最近一次真正落盘的设置快照 —— 「放弃修改」就是回滚到它。
 *
 * 存的是引用而不是深拷贝：每次改动都会产生新的 settings 对象（不可变更新），
 * 旧对象不会被就地改写，所以引用一直代表"那一刻"的内容。
 */
let savedSnapshot: Settings = cloneDefaults();

/**
 * 把当前这版设置推给**另一个窗口**的 store。
 *
 * 为什么需要：岛和设置窗口是两个 webview，各有一份 zustand store，
 * 彼此看不见对方的内存改动。设置窗口改一个值，岛必须立刻跟着变（用户要求"立即应用"），
 * 所以每次改动都广播一次全量设置；收到的一方直接 setState —— 收到就只影响界面，
 * 落盘与否由发送方（是否草稿模式）决定。
 */
function broadcastPreview(next: Settings) {
  void emit("settings://preview", next).catch(() => {
    /* 非 Tauri 环境（纯浏览器预览）忽略 */
  });
}

/**
 * 旧版默认白名单（26.10.1801 及更早）。
 *
 * 为什么需要：盘上存的列表永远优先于 DEFAULT_SETTINGS，直接改默认值对**老配置**
 * 一点作用都没有 —— 用户升级后会以为「加了 Folia」却看不到任何变化。
 * 这里做一次性判断：内容与顺序完全等于旧默认 → 换成新默认（多出 Folia）；
 * 用户只要增删过任意一条，就当作自定义，原样保留。
 */
const LEGACY_DEFAULT_MUSIC_WHITELIST = [
  "QQMusic.exe",
  "cloudmusic.exe",
  "汽水音乐",
  "kugou",
  "PotPlayerMini64.exe",
];

function isLegacyDefaultWhitelist(list: string[]): boolean {
  return (
    list.length === LEGACY_DEFAULT_MUSIC_WHITELIST.length &&
    list.every(
      (v, i) => v.toLowerCase() === LEGACY_DEFAULT_MUSIC_WHITELIST[i].toLowerCase(),
    )
  );
}

/** 本次归一化是否把旧默认白名单升级成了新默认 —— hydrateSettings 据此补一次落盘。 */
let whitelistUpgraded = false;

/**
 * 历史白名单条目的改名表。
 *
 * QQ 音乐新版（v20 起）在 SMTC 上报的应用标识从 `QQMusic.exe` 变成了
 * `Tencent.QQMusic`，旧条目在新版上再也匹配不到。默认值里改了还不够 ——
 * 盘上已经存着用户的白名单，所以这里做一次就地改名（大小写不敏感、整条精确匹配），
 * 只改这一条，其余条目与顺序原样保留。
 */
const WHITELIST_RENAMES: Record<string, string> = {
  "qqmusic.exe": "Tencent.QQMusic",
};

/** 白名单字段规范化：只保留非空字符串（数组存在即为用户意图，空数组＝不过滤，需保留） */
function normalizeWhitelist(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_SETTINGS.musicWhitelist];
  const list = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
    .map((v) => {
      const renamed = WHITELIST_RENAMES[v.toLowerCase()];
      if (renamed) whitelistUpgraded = true;
      return renamed ?? v;
    });
  return isLegacyDefaultWhitelist(list)
    ? (() => {
        whitelistUpgraded = true;
        return [...DEFAULT_SETTINGS.musicWhitelist];
      })()
    : list;
}

/**
 * 通知黑名单规范化。
 *
 * 与白名单不同的是：**数组缺失时返回空数组**（= 不过滤 = 默认全读），
 * 而不是回退到哪个非空默认值 —— 黑名单的"默认"本来就是空。
 */
function normalizeBlacklist(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/**
 * 显示器 key 列表规范化。
 *
 * 缺失 / 非数组 → 空数组（= 跟随当前显示器，与旧行为一致）；最多保留 8 台。
 * key 本身不做格式校验 —— 显示器名字里可能有中文、空格，按原样保存，
 * 枚举不到的那一项由设置页在下次打开时剔除。
 */
function normalizeMonitorKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const list = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  return [...new Set(list)].slice(0, 8);
}

/**
 * 通知保留期允许的取值（天）。0 = 永久。
 *
 * 与设置页下拉的选项一一对应，**不在表内的值会被吸附到最近的合法值**：
 * 用户手改 settings.json 写成 5 天时，下拉不会出现"空白选中"，
 * 而是落到 3 天或 7 天里更近的那个。
 */
const RETENTION_DAYS = [0, 1, 3, 7, 14, 30, 60] as const;
/** 内存监控可选的采样间隔（毫秒），与开发者页的分段一致。 */
const MEMORY_INTERVAL_CHOICES: readonly number[] = [1000, 2000, 5000, 15000];

function normalizeRetentionDays(value: unknown, def: number): number {
  const n = num(value, def, 0, 60);
  if (RETENTION_DAYS.includes(n as (typeof RETENTION_DAYS)[number])) return n;
  return RETENTION_DAYS.reduce((best, d) => (Math.abs(d - n) < Math.abs(best - n) ? d : best), 0);
}

/**
 * 本地歌词接口地址规范化：必须是 http(s) 绝对地址，否则回退默认。
 * 别让一个手改坏的地址静默毁掉整条链路 —— 地址无效时宁可用默认值。
 */
function normalizeEndpoint(value: unknown, def: string): string {
  if (typeof value !== "string") return def;
  const s = value.trim();
  if (!s) return def;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? s : def;
  } catch {
    return def;
  }
}

/** 默认值的深拷贝（避免 resetSettings 后共享引用被后续就地修改） */
function cloneDefaults(): Settings {
  return {
    ...DEFAULT_SETTINGS,
    musicWhitelist: [...DEFAULT_SETTINGS.musicWhitelist],
    notificationBlacklist: [...DEFAULT_SETTINGS.notificationBlacklist],
    customSounds: [...DEFAULT_SETTINGS.customSounds],
  };
}

// —— 逐字段防御性校验 ——
// 磁盘上的 settings.json 可能来自旧版本（缺字段）或被手工改坏（类型不符）。
// 直接 {...DEFAULT_SETTINGS, ...saved} 会把错误类型原样灌进 UI（例如 opacity:"50"），
// 所以这里对每个字段做类型/枚举/范围校验，不合格就回退默认值。
const num = (v: unknown, def: number, min: number, max: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
const bool = (v: unknown, def: boolean): boolean => (typeof v === "boolean" ? v : def);
const str = (v: unknown, def: string): string => (typeof v === "string" ? v : def);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], def: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : def;

/** 内存采样间隔只接受 1/2/5/15 秒，其它值一律回默认。 */
const memoryInterval = (v: unknown, def: number): number =>
  typeof v === "number" && MEMORY_INTERVAL_CHOICES.includes(v) ? v : def;

/**
 * 自定义音效（data URL）规范化。
 *
 * 只接受 `data:audio/...` 开头的串，并挡掉明显超限的（正常上传上限 400KB，
 * base64 后约 533KB；这里留到 800KB 容忍边界，超过就当没设置过）。
 * 不校验音频能否解码 —— 解不了留给播放侧报错，别在设置层猜。
 */
const MAX_CUSTOM_SOUND_CHARS = 800_000;
/** 自定义音效最多存几条（每条最大 800K 字符，再多 settings.json 会太肥） */
export const MAX_CUSTOM_SOUND_ITEMS = 12;

function validSoundData(v: unknown): v is string {
  return typeof v === "string" && v.startsWith("data:audio/") && v.length <= MAX_CUSTOM_SOUND_CHARS;
}

/**
 * 自定义音效库规范化 + 旧字段迁移。
 *
 * 旧版本只有两个字符串字段（notificationSoundCustom / alarmSoundCustom，各存一条），
 * 这里把它们转成音效库里的条目，并把选择重新指向新 id —— 老用户升级后不会「音效没了」。
 */
function normalizeCustomSounds(
  raw: unknown,
  legacyNotify: unknown,
  legacyAlarm: unknown
): { metas: CustomSoundMeta[]; legacy: CustomSound[] } {
  const out: CustomSound[] = [];
  const seen = new Set<string>();
  const push = (item: Partial<CustomSound>, fallbackKind: "notification" | "alarm") => {
    if (!validSoundData(item.data)) return;
    const kind: "notification" | "alarm" =
      item.kind === "notification" || item.kind === "alarm" ? item.kind : fallbackKind;
    let id = typeof item.id === "string" && item.id.startsWith("custom:") ? item.id : "";
    if (!id || seen.has(id)) id = `custom:${Math.random().toString(36).slice(2, 10)}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 40) : "",
      kind,
      data: item.data,
      size: typeof item.size === "number" && Number.isFinite(item.size) ? Math.max(0, item.size) : 0,
    });
  };

  // 已经是「只有元数据」的新格式：data 不存在，直接收
  const pushMeta = (item: Partial<CustomSoundMeta>, fallbackKind: "notification" | "alarm") => {
    if (typeof item.id !== "string" || !item.id.startsWith("custom:")) return;
    if (seen.has(item.id)) return;
    seen.add(item.id);
    out.push({
      id: item.id,
      name: typeof item.name === "string" ? item.name.trim().slice(0, 40) : "",
      kind: item.kind === "notification" || item.kind === "alarm" ? item.kind : fallbackKind,
      size: typeof item.size === "number" && Number.isFinite(item.size) ? Math.max(0, item.size) : 0,
      // 占位：元数据项没有 data，迁移时由 customSounds store 按 id 补齐
      data: "",
    });
  };

  if (Array.isArray(raw)) {
    for (const item of raw as Partial<CustomSound>[]) {
      if (out.length >= MAX_CUSTOM_SOUND_ITEMS) break;
      if (!item || typeof item !== "object") continue;
      if (validSoundData(item.data)) push(item, "notification");
      else pushMeta(item, "notification");
    }
  }
  // 旧版单条字段 → 迁移（id 固定，重复读取不会叠加）
  if (out.length < MAX_CUSTOM_SOUND_ITEMS) {
    push(
      {
        id: "custom:legacy-notify",
        name: "旧自定义通知音",
        kind: "notification",
        data: typeof legacyNotify === "string" ? legacyNotify : undefined,
      },
      "notification"
    );
  }
  if (out.length < MAX_CUSTOM_SOUND_ITEMS) {
    push(
      {
        id: "custom:legacy-alarm",
        name: "旧自定义闹钟音",
        kind: "alarm",
        data: typeof legacyAlarm === "string" ? legacyAlarm : undefined,
      },
      "alarm"
    );
  }

  const metas: CustomSoundMeta[] = out.map(({ id, name, kind, size }) => ({ id, name, kind, size }));
  const legacy = out.filter((s) => s.data.length > 0);
  return { metas, legacy };
}

/** 把旧版 `"custom"` 选择重指到迁移后的条目 */
function remapLegacyChoice(choice: string, sounds: CustomSoundMeta[], kind: "notification" | "alarm"): string {
  if (choice !== "custom") return choice;
  const hit = sounds.find((s) => s.kind === kind);
  return hit ? hit.id : kind === "notification" ? "prompt-short" : "clock-ringing";
}

/** normalizeSettings 顺手收集到的「音频本体」，交给 customSounds store 落盘 */
let legacySoundData: CustomSound[] = [];

/** 把磁盘上的任意内容规范成完整、类型正确的 Settings */
function normalizeSettings(raw: unknown): Settings {
  const d = DEFAULT_SETTINGS;
  if (!raw || typeof raw !== "object") return cloneDefaults();
  const r = raw as Partial<Settings> & {
    notificationSoundCustom?: unknown;
    alarmSoundCustom?: unknown;
  };
  const { metas: customSounds, legacy } = normalizeCustomSounds(
    r.customSounds,
    r.notificationSoundCustom,
    r.alarmSoundCustom
  );
  legacySoundData = legacy;
  return {
    // 外观
    style: oneOf(r.style, ["floating", "docked"] as const, d.style),
    theme: oneOf(r.theme, ["dark", "light"] as const, d.theme),
    language: oneOf(r.language, ["auto", "zh-CN", "en"] as const, d.language),
    borderRadius: num(r.borderRadius, d.borderRadius, 0, 30),
    opacity: num(r.opacity, d.opacity, 0, 100),
    horizontalPosition: oneOf(r.horizontalPosition, ["left", "center", "right"] as const, d.horizontalPosition),
    // 水平可正可负（左右挪）；垂直只允许向下 —— 否则岛会被推到屏幕上方，用户再也点不到
    offsetX: num(r.offsetX, d.offsetX, -200, 200),
    offsetY: num(r.offsetY, d.offsetY, 0, 200),
    minimalWidth: num(r.minimalWidth, d.minimalWidth, 100, 240),
    mediumWidth: num(r.mediumWidth, d.mediumWidth, 160, 360),
    // 交互
    hoverDelay: num(r.hoverDelay, d.hoverDelay, 0, 5000),
    collapseDelay: num(r.collapseDelay, d.collapseDelay, 0, 60000),
    wheelEnabled: bool(r.wheelEnabled, d.wheelEnabled),
    animationSpeed: oneOf(r.animationSpeed, ["slow", "normal", "fast"] as const, d.animationSpeed),
    clickThroughMinimal: bool(r.clickThroughMinimal, d.clickThroughMinimal),
    minimalHidden: oneOf(r.minimalHidden, ["off", "full", "strip"] as const, d.minimalHidden),
    minimalHiddenBarWidth: num(r.minimalHiddenBarWidth, d.minimalHiddenBarWidth, 80, 600),
    // 高级
    autoStart: bool(r.autoStart, d.autoStart),
    debugMode: bool(r.debugMode, d.debugMode),
    logToFile: bool(r.logToFile, d.logToFile),
    logEnabled: bool(r.logEnabled, d.logEnabled),
    logMode: r.logMode === "overwrite" ? "overwrite" : "append",
    webviewContextMenu: bool(r.webviewContextMenu, d.webviewContextMenu),
    memoryMonitorEnabled: bool(r.memoryMonitorEnabled, d.memoryMonitorEnabled),
    memoryMonitorToFile: bool(r.memoryMonitorToFile, d.memoryMonitorToFile),
    memoryMonitorMode: r.memoryMonitorMode === "overwrite" ? "overwrite" : "append",
    memoryMonitorIntervalMs: memoryInterval(r.memoryMonitorIntervalMs, d.memoryMonitorIntervalMs),
    // 显示器
    multiMonitor: bool(r.multiMonitor, d.multiMonitor),
    monitorKeys: normalizeMonitorKeys(r.monitorKeys),
    primaryMonitorKey:
      typeof r.primaryMonitorKey === "string" ? r.primaryMonitorKey.trim() : d.primaryMonitorKey,
    dpiAware: bool(r.dpiAware, d.dpiAware),
    // 天气
    weatherCity: str(r.weatherCity, d.weatherCity),
    // 音乐（数组缺失→默认；空数组→保留，表示"不过滤"）
    musicWhitelist: normalizeWhitelist(r.musicWhitelist),
    // 本地歌词接口
    localLyricEnabled: bool(r.localLyricEnabled, d.localLyricEnabled),
    localLyricEndpoint: normalizeEndpoint(r.localLyricEndpoint, d.localLyricEndpoint),
    localLyricTimeoutMs: num(r.localLyricTimeoutMs, d.localLyricTimeoutMs, 300, 5000),
    wordByWordEnabled: bool(r.wordByWordEnabled, d.wordByWordEnabled),
    localLyricTrust: bool(r.localLyricTrust, d.localLyricTrust),
    amllTtmlEnabled: bool(r.amllTtmlEnabled, d.amllTtmlEnabled),
    // 歌词源策略（枚举值非法一律回默认，不猜）
    lyricProviderPriority: oneOf(
      r.lyricProviderPriority,
      ["auto", "netease", "qqmusic", "kugou"] as const,
      d.lyricProviderPriority,
    ),
    autoBestLyric: bool(r.autoBestLyric, d.autoBestLyric),
    keepPlatformWordLyrics: bool(r.keepPlatformWordLyrics, d.keepPlatformWordLyrics),
    localLyricPriority: oneOf(
      r.localLyricPriority,
      ["local", "online"] as const,
      d.localLyricPriority,
    ),
    // 偏移取整到毫秒：±3000 够覆盖任何播放器/蓝牙链路的手动校准
    lyricOffsetMs: Math.round(num(r.lyricOffsetMs, d.lyricOffsetMs, -3000, 3000)),
    // 按平台的偏移：缺失 / 脏数据回落默认值，逐个 clamp
    lyricPlatformOffsets: (() => {
      const raw = (r.lyricPlatformOffsets ?? {}) as Partial<
        Record<"kugou" | "netease" | "qqmusic", unknown>
      >;
      const fallback = d.lyricPlatformOffsets;
      return {
        kugou: Math.round(num(raw.kugou, fallback.kugou, -3000, 3000)),
        netease: Math.round(num(raw.netease, fallback.netease, -3000, 3000)),
        qqmusic: Math.round(num(raw.qqmusic, fallback.qqmusic, -3000, 3000)),
      };
    })(),
    stageApiEnabled: bool(r.stageApiEnabled, d.stageApiEnabled),
    // token 是凭据：只做「是不是字符串」的兜底，**不要** trim 掉用户粘贴时可能带的空白之外的东西
    stageApiToken: typeof r.stageApiToken === "string" ? r.stageApiToken.trim() : d.stageApiToken,
    stageApiEndpoint: normalizeEndpoint(r.stageApiEndpoint, d.stageApiEndpoint),
    stageApiTimeoutMs: num(r.stageApiTimeoutMs, d.stageApiTimeoutMs, 300, 5000),
    // Now Playing（9863）
    nowPlayingEnabled: bool(r.nowPlayingEnabled, d.nowPlayingEnabled),
    nowPlayingBase: normalizeEndpoint(r.nowPlayingBase, d.nowPlayingBase),
    nowPlayingTimeoutMs: num(r.nowPlayingTimeoutMs, d.nowPlayingTimeoutMs, 300, 5000),
    // 剪贴板（数组缺失→空数组＝不额外排除）
    clipboardEnabled: bool(r.clipboardEnabled, d.clipboardEnabled),
    clipboardCaptureFiles: bool(r.clipboardCaptureFiles, d.clipboardCaptureFiles),
    clipboardCaptureRichText: bool(r.clipboardCaptureRichText, d.clipboardCaptureRichText),
    clipboardDedupe: bool(r.clipboardDedupe, d.clipboardDedupe),
    clipboardMergeDuplicates: bool(r.clipboardMergeDuplicates, d.clipboardMergeDuplicates),
    clipboardPersistent: bool(r.clipboardPersistent, d.clipboardPersistent),
    clipboardMaxEntries: num(r.clipboardMaxEntries, d.clipboardMaxEntries, 0, 99999),
    clipboardDeleteAfterPaste: bool(r.clipboardDeleteAfterPaste, d.clipboardDeleteAfterPaste),
    clipboardPinAfterPaste: bool(r.clipboardPinAfterPaste, d.clipboardPinAfterPaste),
    clipboardToastMode: oneOf(
      r.clipboardToastMode,
      ["notice", "popup"] as const,
      d.clipboardToastMode
    ),
    clipboardNotifyCopy: bool(r.clipboardNotifyCopy, d.clipboardNotifyCopy),
    clipboardSoundEnabled: bool(r.clipboardSoundEnabled, d.clipboardSoundEnabled),
    clipboardSound:
      typeof r.clipboardSound === "string" && r.clipboardSound
        ? r.clipboardSound
        : d.clipboardSound,
    clipboardIgnorePasswordManagers: bool(
      r.clipboardIgnorePasswordManagers,
      d.clipboardIgnorePasswordManagers,
    ),
    clipboardExcludeApps: normalizeBlacklist(r.clipboardExcludeApps),
    clipboardWinVShortcut: bool(r.clipboardWinVShortcut, d.clipboardWinVShortcut),
    clipboardCtrlSpaceShortcut: bool(r.clipboardCtrlSpaceShortcut, d.clipboardCtrlSpaceShortcut),
    clipboardHookAccelerator:
      typeof r.clipboardHookAccelerator === "string" && r.clipboardHookAccelerator.trim()
        ? r.clipboardHookAccelerator.trim()
        : d.clipboardHookAccelerator,
    // 通知（数组缺失→空数组＝不过滤；默认开启读取）
    notificationsEnabled: bool(r.notificationsEnabled, d.notificationsEnabled),
    notificationBlacklist: normalizeBlacklist(r.notificationBlacklist),
    notificationPollMs: num(r.notificationPollMs, d.notificationPollMs, 5000, 60000),
    notificationMaxItems: num(r.notificationMaxItems, d.notificationMaxItems, 5, 100),
    notificationAlert: bool(r.notificationAlert, d.notificationAlert),
    notifySecondaryIslands: bool(r.notifySecondaryIslands, d.notifySecondaryIslands),
    notificationAlertMs: num(r.notificationAlertMs, d.notificationAlertMs, 2000, 15000),
    notificationRetentionDays: normalizeRetentionDays(r.notificationRetentionDays, d.notificationRetentionDays),
    notifyOnAlarm: bool(r.notifyOnAlarm, d.notifyOnAlarm),
    systemNotification: bool(r.systemNotification, d.systemNotification),
    // 音效：取值合法性交给 audio.ts 的 pickSource（未知 id 回退默认音，不会静默变哑）；
    // 自定义音是 data URL，只挡明显异常的超大串（正常上传上限 400KB ≈ base64 533KB）
    notificationSound: remapLegacyChoice(str(r.notificationSound, d.notificationSound), customSounds, "notification"),
    alarmSound: remapLegacyChoice(str(r.alarmSound, d.alarmSound), customSounds, "alarm"),
    customSounds,
    hideOnFullscreen: bool(r.hideOnFullscreen, d.hideOnFullscreen),
    fullscreenHideAnim: oneOf(
      r.fullscreenHideAnim,
      ["fade", "slide", "both"] as const,
      d.fullscreenHideAnim
    ),
    // 快捷键：只保证是字符串（格式合法性交给 Rust parse_combo 判定并回报错误）
    hotkeyQuit: str(r.hotkeyQuit, d.hotkeyQuit),
    hotkeyToggle: str(r.hotkeyToggle, d.hotkeyToggle),
    distinguishSideKeys: bool(r.distinguishSideKeys, d.distinguishSideKeys),
    // HTTP 回环桥
    httpBridgeEnabled: bool(r.httpBridgeEnabled, d.httpBridgeEnabled),
    httpBridgePort: num(r.httpBridgePort, d.httpBridgePort, 1024, 65535),
    // 聊天应用（UIA）
    notifyFeishu: bool(r.notifyFeishu, d.notifyFeishu),
    notifyWeChat: bool(r.notifyWeChat, d.notifyWeChat),
  };
}

/** 启动时从磁盘恢复设置（逐字段校验；缺字段/类型不符回退默认值；失败则整体用默认值） */
export async function hydrateSettings(): Promise<void> {
  // 自定义音效的音频本体在 sounds.json：先把它读进来，试听/播放才拿得到 data
  await useCustomSounds.getState().load();
  try {
    const saved = (await disk.read()) as Partial<Settings> | null;
    const next = normalizeSettings(saved);
    useSettings.setState({ settings: next });
    // 读盘得到的就是"已保存"的基线：之后草稿模式下的「放弃」回滚到这里。
    savedSnapshot = next;
    // 旧版把音频本体写在 settings.json 里：搬进 sounds.json，并把 settings 侧重写成纯元数据。
    // 白名单从旧默认升级到新默认（新增 Folia）同样要落盘一次，否则每次启动都白算一遍。
    if (legacySoundData.length > 0 || whitelistUpgraded) {
      if (legacySoundData.length > 0) {
        useCustomSounds.getState().migrate(legacySoundData);
        legacySoundData = [];
      }
      whitelistUpgraded = false;
      persist(next);
    }
  } catch {
    /* 无存储文件或插件不可用时保持默认值 */
  }
}

export const useSettings = create<SettingsStore>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  state: "minimal",
  currentPage: 0,
  previewMode: false,
  dirty: false,
  setState: (s) => set({ state: s }),
  setCurrentPage: (p) => set({ currentPage: p }),
  updateSettings: (partial) => {
    const next = { ...get().settings, ...partial };
    set({ settings: next });
    if (get().previewMode) {
      // 设置窗口里：只应用、不落盘。岛会通过 settings://preview 立刻跟着变。
      set({ dirty: true });
    } else {
      // 岛内（快捷设置等）与其它页面的改动照旧立即保存。
      savedSnapshot = next;
      set({ dirty: false });
      persist(next);
    }
    broadcastPreview(next);
  },
  resetSettings: () => {
    const defaults = cloneDefaults();
    set({ settings: defaults });
    if (get().previewMode) {
      set({ dirty: true });
      broadcastPreview(defaults);
      return;
    }
    // 重置后立即落盘：否则下次启动会从旧文件读回被重置前的值
    savedSnapshot = defaults;
    set({ dirty: false });
    persist(defaults);
    broadcastPreview(defaults);
  },
  setPreviewMode: (on) => set({ previewMode: on, dirty: false }),
  saveSettings: () => {
    const cur = get().settings;
    savedSnapshot = cur;
    set({ dirty: false });
    persist(cur);
  },
  discardSettings: () => {
    set({ settings: savedSnapshot, dirty: false });
    broadcastPreview(savedSnapshot);
  },
}));

// 模块被首次引入时即尝试恢复（App 会引入本 store）
/**
 * 设置从磁盘恢复完成的信号。
 *
 * 给「只有拿到真实设置才有意义」的本地服务用（例如 HTTP 桥要按
 * `settings.httpBridgeEnabled` 决定起不起）。没有它的话，那些逻辑会在恢复完成前
 * 先按 `DEFAULT_SETTINGS` 跑一遍——默认是关的，于是重启后桥就一直是关的。
 */
export const settingsReady: Promise<void> = hydrateSettings().catch(() => {
  /* 读盘失败就保持默认值，不影响运行 */
});

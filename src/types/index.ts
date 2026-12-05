export type IslandStyle = "floating" | "docked";
export type HorizontalPosition = "left" | "center" | "right";
export type IslandState = "minimal" | "medium" | "expanded" | "maximal";
export type AnimationSpeed = "slow" | "normal" | "fast";
export type ThemeType = "dark" | "light";
/** 语言设置：auto=跟随系统（navigator.language，非中/英回退中文），也可显式固定 */
export type LanguageSetting = "auto" | "zh-CN" | "en";
/** 全屏隐藏的动画方式："fade" 淡入淡出 / "slide" 滑入滑出 / "both" 两者同时 */
export type FullscreenHideAnim = "fade" | "slide" | "both";
/**
 * 最小态隐藏："off" 常显 / "full" 完全隐藏 / "strip" 条状隐藏。
 *
 * 后两者都靠「鼠标贴近屏幕上边缘」唤起（Rust 侧轮询光标，见 island_reveal.rs）——
 * 隐藏后的窗口收不到前端鼠标事件，所以唤起判定不能放在前端。
 */
export type MinimalHidden = "off" | "full" | "strip";

// 主题预设色 — 参考 eIsland + Apple 设计语言
export const THEME_PRESETS: Record<ThemeType, {
  bg: string;       // 底色（不含 alpha）
  text: string;      // 主文字色
  textMuted: string; // 次要文字色
  border: string;    // 边框/分隔线
  sidebarBg: string; // 侧边栏底色
  cardBg: string;    // 设置卡片底色
}> = {
  dark: {
    bg: "rgb(18, 18, 20)",
    text: "#ffffff",
    textMuted: "rgba(255,255,255,0.65)",
    border: "rgba(255,255,255,0.12)",
    sidebarBg: "rgba(0,0,0,0.28)",
    cardBg: "rgba(255,255,255,0.06)",
  },
  light: {
    bg: "rgb(245, 245, 247)",
    text: "#1d1d1f",
    textMuted: "rgba(29,29,31,0.6)",
    border: "rgba(0,0,0,0.12)",
    sidebarBg: "rgba(0,0,0,0.04)",
    cardBg: "rgba(0,0,0,0.05)",
  },
};

/**
 * 一条用户自定义音效的**元数据**（存在 settings.json 里，很小）。
 *
 * 音频本体（data URL，单条可达数百 KB）另存 `sounds.json`，
 * 否则每次改主题/位置等任意设置都要把整块音频重写一遍。
 */
export interface CustomSoundMeta {
  /** 稳定 id，形如 `custom:<8位随机>`；被 notificationSound / alarmSound 引用 */
  id: string;
  /** 显示名（默认取上传时的文件名，可留空则显示「自定义音 N」） */
  name: string;
  /** 归属：通知音与闹钟音各自列出自己的条目 */
  kind: "notification" | "alarm" | "clipboard";
  /** 原始字节数（只在 UI 上显示体积） */
  size: number;
}

/** 一条完整的自定义音效（元数据 + 音频本体，存 `sounds.json`） */
export interface CustomSound extends CustomSoundMeta {
  /** 音频 data URL */
  data: string;
}

export interface Settings {
  // 外观
  style: IslandStyle;
  theme: ThemeType;
  /** 界面语言：auto 跟随系统（回退中文），或显式 zh-CN / en */
  language: LanguageSetting;
  borderRadius: number; // 0-30px
  opacity: number; // 0-100, 0=全透明, 100=完全不透明
  horizontalPosition: HorizontalPosition;
  /**
   * 水平微调（px，可负）：在"水平位置"给出的基准之上再左右挪一点。
   * 两种形态都生效（"贴边"指的是顶边，不限制水平方向）。
   */
  offsetX: number;
  /**
   * 垂直微调（px，仅向下）：「悬浮胶囊」在默认 8px 顶部间距之上再下移。
   * **「贴边挂角」形态忽略它** —— 该形态必须贴住屏幕顶边，这是它的定义。
   */
  offsetY: number;
  minimalWidth: number; // 100-240
  mediumWidth: number; // 160-360
  // 交互
  hoverDelay: number; // ms, default 100
  collapseDelay: number; // ms, default 1500
  wheelEnabled: boolean;
  animationSpeed: AnimationSpeed;
  clickThroughMinimal: boolean;
  /** 最小态隐藏方式（见 MinimalHidden）：默认常显，后两档鼠标贴近屏幕上边缘时临时显示 */
  minimalHidden: MinimalHidden;
  /** 条状隐藏时那条提示的长度（px）；只在 `minimalHidden === "strip"` 时生效 */
  minimalHiddenBarWidth: number;

  // 高级
  autoStart: boolean;
  debugMode: boolean;
  /**
   * 运行时日志总开关（设置页「开发者」）。
   *
   * 关掉 = 什么都不记：内存环也不进，本页只会明说「没有在记录」。
   * `logToFile` 只管「记下来的要不要落盘」，两者不是一回事。
   */
  logEnabled: boolean;
  /** 是否把启动日志写入本地文件（设置页「开发者」）。默认开。 */
  logToFile: boolean;
  /**
   * 日志写入方式：`append` 保留历史，`overwrite` 每次启动清空文件。
   * 只影响「下一次启动」——本次运行的文件已经打开。
   */
  logMode: "append" | "overwrite";
  /**
   * 是否放行 WebView2 自带的浏览器右键菜单（检查元素 / 另存为 / 打印…）。
   * 默认关：正常使用时右键不该冒出浏览器菜单；排查界面问题时在开发者页打开。
   */
  webviewContextMenu: boolean;
  /**
   * 内存监控总开关（设置页「开发者」）。开着才会定时采样各进程 CPU/内存。
   * 默认关：采样要遍历进程、读句柄，属于排查工具而不是日常功能。
   */
  memoryMonitorEnabled: boolean;
  /** 采样结果是否写入 `memory.log`。默认开（开关打开时）。 */
  memoryMonitorToFile: boolean;
  /** 内存采样文件写入方式：`append` / `overwrite`（下次开启时生效）。 */
  memoryMonitorMode: "append" | "overwrite";
  /** 采样间隔（毫秒）：1000 / 2000 / 5000 / 15000。 */
  memoryMonitorIntervalMs: number;

  // 显示器
  multiMonitor: boolean;
  /**
   * 岛显示在哪些显示器上（`list_monitors` 的 key，多选）。
   *
   * 空数组 = 保持原有行为（跟随岛当前所在/主显示器）；非空 = 岛摆在选中的
   * 第一台显示器上。key 由「名字@宽x高+x,y」拼成，拔掉显示器后前端会把
   * 匹配不到的 key 自动剔除（回落成空数组）。
   */
  monitorKeys: string[];
  /**
   * 主岛固定放在哪台显示器上（`list_monitors` 的 key；空 = 跟随当前显示器）。
   *
   * 决定的是**哪块岛是主岛**：多选时把 this 指定的显示器排到第一位（`main` 占第一位），
   * 其余显示器依次变成 `island-1`…。没勾选这台时自动补进列表，保证主岛就在它上面。
   * 与 `monitorKeys` 用同一套 key，显示器拔掉后由前端剔除、回落为空。
   */
  primaryMonitorKey: string;
  dpiAware: boolean;

  // 天气
  weatherCity: string; // 空=按 IP 定位

  // 音乐
  /**
   * 播放器白名单：进程名/应用标识片段（忽略大小写、子串匹配）。
   * 非空时只有匹配到的播放器才会触发歌曲信息获取；为空表示不过滤。
   */
  musicWhitelist: string[];

  // 本地歌词接口（本机第三方程序的兼容接口，目前实现的是 Folia 的 32109）
  /**
   * 是否启用本地歌词接口。关掉＝完全不请求本机服务（级联只剩网络源）。
   * 默认开启：它是唯一能给出逐字（卡拉OK）歌词的来源。
   */
  localLyricEnabled: boolean;
  /** 接口地址。默认 Folia 的 http://127.0.0.1:32109/v1/lyric */
  localLyricEndpoint: string;
  /**
   * 单次请求的真超时（ms）。本机回环服务要么秒回、要么没在跑，
   * 不值得为它等 —— 超时就当没有，继续走网络级联。
   */
  localLyricTimeoutMs: number;
  /**
   * 是否显示逐字（卡拉OK）高亮。
   * 关掉则只按行高亮；数据侧照样取，只是不保留逐字时间轴。
   */
  wordByWordEnabled: boolean;
  /**
   * 完全信任本地歌词：**接口只要返回歌词就直接用，不核对曲目**。
   *
   * 默认「否」——此时仍会核对，但核对只在**解析得出身份**时才生效：
   * 歌词文件里没有可解析的曲目信息（实测 `op：风升乐起` 这种片头标记）
   * 会被当作「无法核对」而采用，不会被误当成「不符」丢掉。
   *
   * 打开后连「明确不符」也采用 —— 适用于「Folia 就是我的歌词显示、
   * 里面放的一定是我在听的那首」的用法。代价：Folia 若切到了别的歌，
   * 岛上会显示那首歌的歌词（与 Folia 窗口一致，肉眼可见、可自行关掉）。
   */
  localLyricTrust: boolean;
  /**
   * AMLL TTML DB（社区 TTML 歌词库，amll-dev/amll-ttml-db）。
   *
   * 它是**网络源**（数据在 GitHub / jsDelivr 上），给的是原生逐字 + 译文，
   * 质量高于几个搜索源，但国内直连常不通 —— 所以默认关闭。
   * 打开后：首次拉一次索引（约 1.7 MB，缓存 30 分钟），命中才去取那一份 TTML；
   * 拉不到时静默熔断 10 分钟，不影响其它源。
   */
  amllTtmlEnabled: boolean;
  /**
   * 歌词匹配优先级。
   *
   * "auto"（默认）= 跟随当前播放器的来源（SMTC app 名）选主源，与 eIsland 一致；
   * 其余 = 强制把这个平台当主源（其余源仍按顺序回退）。
   */
  lyricProviderPriority: "auto" | "netease" | "qqmusic" | "kugou";
  /**
   * 自动在多个源之间挑「最佳」歌词（完整级联）。
   *
   * 打开（默认）= 本地源 → AMLL → 主源 → 其余源 → LRCLIB，命中即返回；
   * 关掉 = 只向 `lyricProviderPriority` 选定的那个源请求，不再跨源兜底 ——
   * 「我就固定用这个平台，别拿别家的歌词糊弄我」时关掉它。
   */
  autoBestLyric: boolean;
  /**
   * 保留平台自带的逐字歌词。
   *
   * 打开（默认）：某个源已经给出逐字时间轴（QQ QRC / 网易云 YRC / 酷狗 KRC / AMLL）
   * 就原样采用，不再用 QQ QRC 去覆盖它。
   * 关掉：即使已经有逐字，也允许用 QQ QRC 覆盖 —— QRC 的字级粒度有时比别的源更准，
   * 代价是换成 QQ 那一版的歌词文本（可能与平台显示的分行不同）。
   */
  keepPlatformWordLyrics: boolean;
  /**
   * 本地歌词接口的优先级。
   *
   * "local"（默认）= 先问本机接口（就在回环上，命中就一次网络请求都不用发）；
   * "online" = 先走网络级联，全都没命中再回头问本地接口。
   */
  localLyricPriority: "local" | "online";
  /**
   * 全局歌词时间偏移（ms）。正值＝歌词整体**延后**，负值＝提前。
   *
   * 各平台上报的播放位置不在同一基准上（QQ/网易云/酷狗都有人反馈几十~几百毫秒的偏差，
   * 蓝牙耳机还会再加一截），这里给的是一次性平移，调到对得上为止。
   */
  lyricOffsetMs: number;
  /**
   * 按平台追加的歌词偏移（ms，符号同全局：正值延后、负值提前）。
   *
   * 播放器上报 position 的基准各不相同，量级差到几百毫秒，用一个全局值只能
   * 迁就其中一家。这里按「歌词最终来自哪个平台」各配一份，最终偏移 = 全局 + 平台。
   * 默认值来自用户实测（酷狗 -850、网易云 -450、QQ 音乐 -220）。
   */
  lyricPlatformOffsets: {
    kugou: number;
    netease: number;
    qqmusic: number;
  };
  /**
   * Stage API（Folia 32107）：**唯一能给出播放进度的本地源**。
   *
   * 实测它能给曲名 / 歌手 / 专辑 / 时长 / 当前位置 / 播放状态 / 封面，以及
   * `controlCapabilities`（play/pause/resume/seek/previous/next）。
   * 但除 `/stage/health` 外**全部需要 Bearer token** —— 所以默认关闭，
   * 没填 token 时必然 401。
   */
  stageApiEnabled: boolean;
  /** Stage API 的 Bearer token（在 Stage 客户端里复制）。只存在本地设置里。 */
  stageApiToken: string;
  stageApiEndpoint: string;
  /** 单次请求超时（ms）。本机回环服务不该慢。 */
  stageApiTimeoutMs: number;
  /**
   * Now Playing（`Widdit/now-playing-service`，默认 9863）—— 本机第三方「正在播放」服务。
   *
   * 它是**唯一同时给逐字歌词与播放进度**的本地源（无鉴权），所以默认开启；
   * 没装/没开时只是几次毫秒级的连接失败，静默降级到 SMTC + 网络级联。
   *
   * ⚠️ 它的进度是**推算**的：只跟播放/暂停，**不跟 seek**（网易云/全民K歌除外）。
   * 这是它的设计，不是故障 —— 见 `playbackSources/nowplaying.ts` 文件头。
   */
  nowPlayingEnabled: boolean;
  /** 服务地址（无尾斜杠）。端口默认 9863，可在它的 config.json 里改。 */
  nowPlayingBase: string;
  /** 单次请求的真超时（ms）—— 本机回环服务要么秒回、要么没在跑。 */
  nowPlayingTimeoutMs: number;

  // 剪贴板
  /**
   * 剪贴板历史总开关。默认**关闭**。
   *
   * 这是一项隐私敏感能力：打开后岛上会记录你复制的所有文字/图片/文件路径
   * （密码管理器等敏感来源除外）。关掉后监听线程直接跳过，不采集。
   */
  clipboardEnabled: boolean;
  /** 采集文件与目录路径（`CF_HDROP`）。 */
  clipboardCaptureFiles: boolean;
  /** 采集富文本（`CF_HTML`，同时保留纯文本兜底）。 */
  clipboardCaptureRichText: boolean;
  /**
   * 去重：连续复制同一内容时移动而不是新增一条。
   *
   * 与 TieZ 同义（它的 `app.deduplicate`），默认开。
   * 现在被「重复内容合并」取代，保留字段只为兼容旧配置。
   */
  clipboardDedupe: boolean;
  /** 重复内容合并：同一内容再次复制时把旧记录挪到最前，而不是新增一条。 */
  clipboardMergeDuplicates: boolean;
  /** 持久化存储：关掉后退出应用即清空历史。 */
  clipboardPersistent: boolean;
  /** 存储上限（条数）。0 = 不限；超过后删最旧的未置顶条目。 */
  clipboardMaxEntries: number;
  /** 粘贴后自动删除该条（置顶的不删）。 */
  clipboardDeleteAfterPaste: boolean;
  /** 粘贴后置顶到第一条。 */
  clipboardPinAfterPaste: boolean;
  /**
   * 提示样式：`notice` = 岛内新通知提醒（短暂展开岛显示内容）；
   * `popup` = 鼠标旁 2.5 秒悬浮小窗（不碰岛）。
   */
  clipboardToastMode: "notice" | "popup";
  /** 系统里复制（被采集进历史）时也弹提示。默认关 —— 每次外部复制都弹会打扰。 */
  clipboardNotifyCopy: boolean;
  /** 剪贴板提示音：复制/粘贴时是否发声 */
  clipboardSoundEnabled: boolean;
  /** 剪贴板提示音的音源 id（内置音 / 自定义音 id / `none`） */
  clipboardSound: string;
  /**
   * 自动忽略密码管理器（1Password / Bitwarden / KeePass / LastPass / Dashlane 等）。
   * 默认开 —— 这类应用几乎总是在复制密码。
   */
  clipboardIgnorePasswordManagers: boolean;
  /** 额外排除的应用（exe 名或窗口标题片段，小写子串匹配，逗号/换行分隔）。 */
  clipboardExcludeApps: string[];
  /**
   * Win+V 双向开关：按一次打开岛上的剪贴板页，再按一次退回原来的状态。
   *
   * 默认关 —— 打开后 Windows 自带的剪贴板历史（Win+V）不再弹出，
   * 因为我们用低级键盘钩子把 Win+V 吞掉了。
   */
  clipboardWinVShortcut: boolean;
  /** Ctrl+Space 打开剪贴板页（Win+V 没被接管时的替代键）。 */
  clipboardCtrlSpaceShortcut: boolean;
  /**
   * 自定义打开快捷键（Tauri accelerator 写法，例如 `Ctrl+Shift+V`）。
   *
   * 与 `clipboardCtrlSpaceShortcut` 并存：那个是「用默认的 Ctrl+Space」总开关，
   * 这个是具体键位，都是同一个键盘钩子处理。
   */
  clipboardHookAccelerator: string;

  // 通知
  /** 是否读取系统通知（读取的是用户全部系统通知，默认开启） */
  notificationsEnabled: boolean;
  /**
   * 通知黑名单：不读取/不显示这些应用的通知。
   * 匹配 `PrimaryId`（app_id）或推导出的显示名，忽略大小写 + 子串匹配。
   * **为空表示不过滤**（默认全读）。与 musicWhitelist 是相反语义，别混。
   */
  notificationBlacklist: string[];
  /** 通知轮询间隔（ms）。每次读取要复制约 3.3MB 库快照，不要低于 5000 */
  notificationPollMs: number;
  /** 通知列表最多显示条数 */
  notificationMaxItems: number;
  /** 新通知到达时短暂展开岛提醒（关掉则只进列表、不弹） */
  notificationAlert: boolean;
  /**
   * 多显示器时副岛是否也弹新通知提醒。
   *
   * 关闭（默认）= 只有主岛弹提醒；打开 = 所有岛都弹。**声音提示不受这个开关影响**：
   * 通知音/闹钟音永远只在主岛播，否则两块屏会重音。
   */
  notifySecondaryIslands: boolean;
  /** 提醒停留时长（ms）。鼠标悬停在提醒上时不自动收起 */
  notificationAlertMs: number;
  /**
   * 通知列表保留时长（天）。**0 = 永久保留**。
   *
   * 只决定"列表里还显示多久以内的通知"：超过这个时长的条目不再出现在列表里
   * （系统通知库本身仍由 Windows 保管，这里不做删除）。
   * 可选值与设置页下拉一一对应：0 / 1 / 3 / 7 / 14 / 30 / 60。
   */
  notificationRetentionDays: number;
  /**
   * 日程/闹钟通知开关。
   * ⚠️ 本期只落字段与开关，**没有真实触发器** —— 日程数据来源尚未定义。
   * 接入日程模块后由它读取本开关，届时再补调用方（见 Temp/plans/notifications-plan.md §3.7）。
   */
  notifyOnAlarm: boolean;
  /** 是否向 Windows 推送系统通知（关掉＝只在岛内提醒，不发系统横幅） */
  systemNotification: boolean;
  /**
   * 通知音效。取值为 `src/services/audio.ts` 里 `NOTIFICATION_SOUNDS` 的 id、
   * `customSounds` 里某个条目的 id，或 `"none"`（静音）。
   * 未知 id 会回退到默认音，不会静默变哑。
   */
  notificationSound: string;
  /** 闹钟音效，口径同 notificationSound（取值来自 `ALARM_SOUNDS`） */
  alarmSound: string;
  /**
   * 用户自定义音效库的**元数据**：可存多个、可删除，通知音与闹钟音各自按 `kind` 取用。
   * 音频本体在 `sounds.json`（见 `src/stores/customSounds.ts`），这里只留 id/名字/体积，
   * 保证 settings.json 不会因为音效而变大。
   */
  customSounds: CustomSoundMeta[];
  /**
   * 全屏隐藏（默认开）。
   *
   * 检测在 Rust 侧（`SHQueryUserNotificationState`，见 src-tauri/src/fullscreen.rs），
   * 命中全屏游戏 / 全屏演示 / PPT 放映时把窗口 `hide()`，退出全屏后恢复并重设置顶。
   * 这里只存开关；全屏期间新通知**只进列表、不弹提醒**（闹钟将来是唯一例外）。
   */
  hideOnFullscreen: boolean;
  /**
   * 全屏隐藏用哪种动画。两者是**独立的两条动画**，所以分开可选：
   *   - `"fade"`  淡入淡出：窗口不动，整棵岛体 opacity 0↔1；
   *   - `"slide"` 滑入滑出：窗口整体上滑出屏幕（getTargetPos 的收拢分支），完全不改透明度；
   *   - `"both"`  两者同时跑（默认，也是本功能最初验收的形态）。
   */
  fullscreenHideAnim: FullscreenHideAnim;
  /**
   * 全局快捷键：退出应用（默认 "Alt+Z"）。
   * 文本格式由 Rust 侧 hotkeys.rs parse_combo 解析："Alt+Shift+X" / "Ctrl+F1" 等；
   * 注册失败（键被占用）走 `hotkey://error` 事件，前端设置页必须显示。
   */
  hotkeyQuit: string;
  /**
   * 全局快捷键：隐藏/显示灵动岛（默认 "Alt+C"）。
   * 手动隐藏标记（MANUAL_HIDDEN）与全屏隐藏独立，全屏检测不会把快捷键藏起的岛抢回来。
   */
  hotkeyToggle: string;
  /**
   * 全局快捷键是否区分左右修饰键（默认 false = 与旧行为一致，任一侧都触发）。
   * 开启后录制会记成 "LCtrl+R" / "RCtrl+R"；已有 "Ctrl+R" 这类旧值按左键处理，
   * 界面显示为左键，但存储字符串不变（Rust 侧 parse_combo 识别 L/R 前缀）。
   */
  distinguishSideKeys: boolean;
  /**
   * HTTP 回环桥：是否启用。
   * 启用后外部应用可通过本地 HTTP 接口推送通知到岛。
   */
  httpBridgeEnabled: boolean;
  /**
   * HTTP 回环桥端口。
   * 默认 32110，如果该端口被占用，Rust 侧会自动尝试 32111-32119。
   */
  httpBridgePort: number;
  /**
   * 飞书消息接入：是否启用。
   *
   * 开启后 Rust 侧每秒读一遍飞书主窗口的会话列表（UIA，`a11y_feed_card_item`），
   * 未读数上升才发提醒。标签（外部 / 机器人 / 官方 / 全员）会放在正文最前面。
   */
  notifyFeishu: boolean;
  /**
   * 微信消息接入：是否启用。
   *
   * 开启后 Rust 侧每秒读一遍微信会话列表（UIA，`mmui::ChatSessionCell`），
   * 未读数上升才发提醒；微信在前台或弹着对话框时只同步、不提醒。
   *
   * 注意：微信的 UIA 树是「被打开过一次」之后才构建的。本次开机没打开过微信时
   * 读不到任何内容 —— 那种情况我们会发一条「需要打开一次微信」的提示，
   * 设置页也会把这一路显示成未就绪。打开一次即可，之后收进托盘也仍然可读。
   */
  notifyWeChat: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  style: "floating",
  theme: "dark",
  language: "auto",
  borderRadius: 24,
  opacity: 100,
  horizontalPosition: "center",
  offsetX: 0,
  offsetY: 0,
  minimalWidth: 220,
  // 300：悬浮态音乐页不需要歌词行，回到原始宽度（曾为放歌词临时改成 340）
  mediumWidth: 300,

  hoverDelay: 100,
  collapseDelay: 1500,
  wheelEnabled: true,
  animationSpeed: "normal",
  clickThroughMinimal: false,
  minimalHidden: "off",
  minimalHiddenBarWidth: 180,

  autoStart: true,
  debugMode: false,
  logEnabled: true,
  logToFile: true,
  logMode: "append",
  webviewContextMenu: false,
  memoryMonitorEnabled: false,
  memoryMonitorToFile: true,
  memoryMonitorMode: "append",
  memoryMonitorIntervalMs: 2000,

  multiMonitor: false,
  monitorKeys: [],
  // 空 = 主岛跟随当前显示器；非空 = 主岛固定在这台，其余显示器排在其后
  primaryMonitorKey: "",
  dpiAware: true,

  weatherCity: "",

  // 默认白名单参考 eIsland
  // "Folia" 同时覆盖三种上报形式：进程名 Folia.exe、带路径的 id、打包应用 AUMID
  // （实测开始菜单 AppID = top.izuna.foliamajor，SMTC 侧形如 top.izuna.foliamajor_xxx!App）。
  // 匹配是 case-insensitive 子串包含，写 "Folia" 一处就够。
  musicWhitelist: [
    "Tencent.QQMusic",
    "cloudmusic.exe",
    "汽水音乐",
    "kugou",
    "PotPlayerMini64.exe",
    "Folia",
  ],

  // 本地歌词接口（默认指向 Folia；关掉后级联只剩网络源）
  localLyricEnabled: true,
  localLyricEndpoint: "http://127.0.0.1:32109/v1/lyric",
  localLyricTimeoutMs: 1200,
  wordByWordEnabled: true,
  localLyricTrust: false,
  // AMLL TTML DB：默认关闭（数据在 GitHub 上，国内常需代理）
  amllTtmlEnabled: false,
  // 歌词源策略：默认跟随播放器、完整级联、保留平台自带逐字、本地优先
  lyricProviderPriority: "auto",
  autoBestLyric: true,
  keepPlatformWordLyrics: true,
  localLyricPriority: "local",
  lyricOffsetMs: 0,
  // 用户实测：三家播放器上报 position 的基线差到几百毫秒，各给一份默认值
  lyricPlatformOffsets: { kugou: -850, netease: -450, qqmusic: -220 },
  stageApiEnabled: false,
  stageApiToken: "",
  stageApiEndpoint: "http://127.0.0.1:32107",
  stageApiTimeoutMs: 1200,
  // Now Playing（9863）：默认开启，没装/没开时静默降级
  nowPlayingEnabled: true,
  nowPlayingBase: "http://127.0.0.1:9863",
  nowPlayingTimeoutMs: 1200,

  // 剪贴板（隐私敏感，默认关闭；其它采集选项默认开）
  clipboardEnabled: false,
  clipboardCaptureFiles: true,
  clipboardCaptureRichText: true,
  clipboardDedupe: true,
  clipboardMergeDuplicates: true,
  clipboardPersistent: true,
  // 0 = 不限；TieZ 的上限是 99999，我们同口径
  clipboardMaxEntries: 0,
  clipboardDeleteAfterPaste: false,
  clipboardPinAfterPaste: false,
  // 提示: 岛内通知提醒更接近系统 toast，默认用它；想贴鼠标就切 popup
  clipboardToastMode: "notice",
  // 外部复制也弹 = 打扰型，默认关
  clipboardNotifyCopy: false,
  clipboardSoundEnabled: true,
  clipboardSound: "prompt-short",
  clipboardIgnorePasswordManagers: true,
  clipboardExcludeApps: [],
  // Win+V 抢键会顶掉系统的剪贴板历史，所以默认关，由用户显式打开
  clipboardWinVShortcut: false,
  clipboardCtrlSpaceShortcut: true,
  clipboardHookAccelerator: "Ctrl+Space",

  // 通知（用户口径：默认开启读取、默认不过滤）
  notificationsEnabled: true,
  notificationBlacklist: [],
  notificationPollMs: 10000,
  notificationMaxItems: 20,
  notificationAlert: true,
  // 多显示器默认只有主岛弹提醒（副岛要显式打开；声音永远只在主岛）
  notifySecondaryIslands: false,
  notificationAlertMs: 5000,
  // 默认永久保留：不改用户已有的列表行为（想清理时自己去设置里挑 1/3/7/14/30/60 天）
  notificationRetentionDays: 0,
  notifyOnAlarm: true,
  /**
   * 是否向 Windows 推送系统通知（默认开）。
   * 关掉后应用内的提醒卡片/声音照旧，只是不再进系统通知中心 ——
   * 适合「不想被系统横幅打断、只看岛」的用法。见 `src/services/notify.ts`。
   */
  systemNotification: true,
  // 音效：默认用素材里的「简短提示音」与「alarm-clock-ringing」
  notificationSound: "prompt-short",
  alarmSound: "clock-ringing",
  customSounds: [],

  // 全屏隐藏：默认开（用户口径）
  hideOnFullscreen: true,
  // 默认两者同时跑，与最初验收的观感一致；只想看一种时去设置里改
  fullscreenHideAnim: "both",
  // 全局快捷键（用户口径：ALT+Z 退出应用、ALT+C 隐藏/显示）
  hotkeyQuit: "Alt+Z",
  hotkeyToggle: "Alt+C",
  // 默认不区分左右（旧配置的 Ctrl+X 依然任意一侧都触发；开启后旧值按左键处理）
  distinguishSideKeys: false,
  // HTTP 回环桥：默认关闭，端口 32110
  httpBridgeEnabled: false,
  httpBridgePort: 32110,
  // 聊天应用（UIA 读会话列表）：两个来源默认都开；读不到时只提示，不动微信窗口
  notifyFeishu: true,
  notifyWeChat: true,
};

export const ANIMATION_DURATION: Record<AnimationSpeed, number> = {
  slow: 380,
  normal: 280,
  fast: 180,
};

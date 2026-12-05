/**
 * 剪贴板历史的**前端外壳**。
 *
 * 采集、去重、入库全在 Rust 侧（`src-tauri/src/clipboard.rs`）：它 250ms 看一次
 * `GetClipboardSequenceNumber`，变了才读剪贴板 —— 所以前端不该轮询，也不需要
 * 常驻线程，只要在拿到 `clipboard:new` 事件时重新拉一页。
 *
 * 设置是唯一真源：Rust 侧的 `Config` 默认**关闭**，必须由前端在岛挂载时、
 * 以及每次相关设置变化时 push 过去（见 `App.tsx` 的 `useClipboardSync`）。
 * 这样「前端没起来」或「设置窗口崩了」都不会留下一个偷偷记录的进程。
 */
import { invoke } from "@tauri-apps/api/core";
import type { Settings } from "../types";
import { useSettings } from "../stores/settings";
import { pushClipToast } from "../stores/clipToast";
import { recordError } from "./appLog";

/**
 * 所有剪贴板命令的统一入口：失败先记进开发者页日志，再原样抛给调用方。
 *
 * `invoke` 的失败以前只在 DevTools 里可见 —— 用户看到的是「点了没反应」，
 * 也没法把原因抄出来。这里补上留痕，但不改变任何调用方的控制流。
 */
async function cmd<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (e) {
    recordError(`clipboard:${name}`, e);
    throw e;
  }
}

export type ClipboardKind = "text" | "rich_text" | "image" | "file" | "code";

/** 列表筛选：`all` 之外都是单类；`url` / `pinned` 是派生筛选（不是 content_type）。 */
export type ClipboardFilter = "all" | ClipboardKind | "url" | "pinned";

export interface ClipboardItem {
  id: number;
  kind: ClipboardKind;
  /** 文本内容 / 文件路径（换行分隔）/ 图片附件相对路径。 */
  content: string;
  /** 一行摘要，列表直接显示它。 */
  preview: string;
  /** 富文本的 CF_HTML 原文（仅 `rich_text`）。 */
  html: string | null;
  /** 来源应用名（可执行文件名）。 */
  sourceApp: string;
  /** 来源可执行文件完整路径（能拿到时）。 */
  sourcePath: string | null;
  /** 采集时间（毫秒时间戳）。 */
  timestamp: number;
  pinned: boolean;
  sizeBytes: number;
  /** 图片附件的相对路径（仅 `image`，用于转成 asset URL 显示）。 */
  imagePath: string | null;
  /** 用户打的标签。 */
  tags: string[];
}

export interface ClipboardTag {
  name: string;
  color: string | null;
  /** 用到这个标签的条目数。 */
  count: number;
}

export interface ClipboardStats {
  total: number;
  text: number;
  richText: number;
  image: number;
  file: number;
  attachmentBytes: number;
  dbPath: string;
}

/** 一次拉取上限：列表是虚拟化的，但 500 条足够铺满任何视口。 */
export const CLIPBOARD_PAGE_SIZE = 100;

/**
 * 把设置里的剪贴板开关下发给 Rust。
 *
 * 只在「岛」窗口调用：设置窗口也跑同一份 bundle，但采集线程属于应用级，
 * 两个窗口重复下发只会互相覆盖（设置窗口的预览态甚至会用还没保存的值覆盖）。
 */
export async function configureClipboard(settings: Settings): Promise<void> {
  try {
    await cmd("clipboard_configure", {
      config: {
        enabled: settings.clipboardEnabled,
        captureFiles: settings.clipboardCaptureFiles,
        captureRichText: settings.clipboardCaptureRichText,
        dedupe: settings.clipboardDedupe,
        ignorePasswordManagers: settings.clipboardIgnorePasswordManagers,
        excludeApps: settings.clipboardExcludeApps,
        winVShortcut: settings.clipboardWinVShortcut,
        ctrlSpaceShortcut: settings.clipboardCtrlSpaceShortcut,
        hookAccelerator: settings.clipboardHookAccelerator,
        persistent: settings.clipboardPersistent,
        maxEntries: settings.clipboardMaxEntries,
        mergeDuplicates: settings.clipboardMergeDuplicates,
        deleteAfterPaste: settings.clipboardDeleteAfterPaste,
        pinAfterPaste: settings.clipboardPinAfterPaste,
        notifyCopy: settings.clipboardNotifyCopy,
      },
    });
  } catch {
    // 非 Tauri 环境（浏览器 npm run dev）里没有这条命令，静默忽略即可。
  }
}

export async function listClipboard(
  options: {
    limit?: number;
    offset?: number;
    query?: string;
    filter?: ClipboardFilter;
    /** 标签视图：给一个或多个标签名，命中任一即返回（并集）。 */
    tags?: string[];
  } = {}
): Promise<ClipboardItem[]> {
  try {
    return await cmd<ClipboardItem[]>("clipboard_list", {
      limit: options.limit ?? CLIPBOARD_PAGE_SIZE,
      offset: options.offset ?? 0,
      query: options.query?.trim() || null,
      kind: options.filter && options.filter !== "all" ? options.filter : null,
      tags: options.tags && options.tags.length > 0 ? options.tags : null,
    });
  } catch {
    return [];
  }
}

/** 给一条历史打标签（返回规整后的标签，服务端会去重/截断）。 */
export async function setClipboardTags(id: number, tags: string[]): Promise<string[]> {
  try {
    return await cmd<string[]>("clipboard_set_tags", { id, tags });
  } catch {
    return tags;
  }
}

export async function listClipboardTags(): Promise<ClipboardTag[]> {
  try {
    return await cmd<ClipboardTag[]>("clipboard_tags");
  } catch {
    return [];
  }
}

export async function createClipboardTag(name: string, color?: string | null): Promise<ClipboardTag[]> {
  return await cmd<ClipboardTag[]>("clipboard_tag_create", { name, color: color ?? null });
}

export async function renameClipboardTag(oldName: string, newName: string): Promise<ClipboardTag[]> {
  return await cmd<ClipboardTag[]>("clipboard_tag_rename", { oldName, newName });
}

export async function deleteClipboardTag(name: string): Promise<ClipboardTag[]> {
  return await cmd<ClipboardTag[]>("clipboard_tag_delete", { name });
}

/** 打开剪贴板数据目录（设置页按钮）。 */
export async function openClipboardFolder(): Promise<void> {
  await cmd<string>("clipboard_open_folder");
}

export async function deleteClipboard(ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  // 不吞错：调用方（岛屿页 / 标签管理）要把失败原因显示给用户，
  // 否则「点了没反应」会被当成界面坏了。
  await cmd("clipboard_delete", { ids });
}

/** 清空历史：Rust 侧只删未置顶的条目，置顶的留着。 */
export async function clearClipboard(): Promise<void> {
  await cmd("clipboard_clear");
}

export async function clipboardStats(): Promise<ClipboardStats | null> {
  try {
    return await cmd<ClipboardStats>("clipboard_stats");
  } catch {
    return null;
  }
}

/**
 * 把一张历史图片读成 data URL。
 *
 * 不直接用 `imagePath` 当 URL：WebView2 里没有开 asset 协议，文件路径打不开。
 * 命令层读自己写的附件目录，返回 `data:image/png;base64,…`；这里按 id 缓存，
 * 列表反复渲染不会重复读盘。
 */
const imageCache = new Map<number, string>();

export async function clipboardImage(id: number): Promise<string | null> {
  const cached = imageCache.get(id);
  if (cached) return cached;
  try {
    const data = await cmd<string>("clipboard_image_data", { id });
    imageCache.set(id, data);
    return data;
  } catch {
    return null;
  }
}

/**
 * 把一条历史放回剪贴板（只复制，不粘贴）。
 *
 * Rust 侧写完会记下剪贴板序号，监听线程跳过这一次 —— 否则「点历史去粘贴」
 * 会把自己刚放进去的内容再记一条历史。
 */
export async function copyClipboard(id: number): Promise<void> {
  await cmd("clipboard_copy", { id });
}

/**
 * 放回剪贴板并模拟一次 Ctrl+V。
 *
 * 失败会抛出带中文原因的错误（最常见的是目标窗口有管理员权限，UIPI 拦住
 * SendInput），调用方直接把 `String(e)` 显示给用户即可。
 */
/**
 * 粘贴一条历史。
 *
 * `rich` 决定剪贴板里要不要带上 HTML：单击 = 纯文本（任何输入框都只出字），
 * 右键 = 带格式（Word、邮件里保留加粗与颜色）。
 */
export async function pasteClipboard(id: number, rich = false): Promise<void> {
  await cmd("clipboard_paste", { id, rich });
}

/**
 * 手动新增一条文字历史（标签管理页的「+」）。
 *
 * 只落库、不碰系统剪贴板：用户可能是要「存一句常复制的话」，不希望在输入框里
 * 弹出别的东西。返回新条目的 id。
 */
export async function createClipboardEntry(text: string, tags: string[] = []): Promise<number> {
  return await cmd<number>("clipboard_create_entry", { text, tags });
}

/** 编辑一条文字类条目（图片/文件/富文本由 Rust 侧拒绝）。返回落库后的标签。 */
export async function updateClipboardEntry(
  id: number,
  text: string,
  tags: string[] = []
): Promise<string[]> {
  return await cmd<string[]>("clipboard_update_entry", { id, text, tags });
}

export interface TiezImportReport {
  path: string;
  imported: number;
  skipped: number;
  attachments: number;
  savedTags: number;
  errors: string[];
}

/** 把 TieZ 的库**复制**进我们的库（源库只读，导入后可随意编辑）。 */
export async function importTiezDatabase(path?: string): Promise<TiezImportReport> {
  return await cmd<TiezImportReport>("clipboard_import_tiez", {
    path: path && path.trim() ? path.trim() : null,
  });
}

export interface TiezExportReport {
  path: string;
  exported: number;
  attachments: number;
  savedTags: number;
}

/**
 * 导出成 TieZ 能直接打开的库。
 *
 * 不传目录时后端导到剪贴板目录下的 `export-<时间戳>`（设置页没有目录选择器，
 * 而「打开文件夹」打的正是剪贴板目录）。
 */
export async function exportTiezDatabase(directory = ""): Promise<TiezExportReport> {
  return await cmd<TiezExportReport>("clipboard_export_tiez", {
    path: directory.trim() ? directory : null,
  });
}

/** 置顶 / 取消置顶。 */
export async function setClipboardPinned(id: number, pinned: boolean): Promise<boolean> {
  return cmd<boolean>("clipboard_set_pinned", { id, pinned });
}

/** 在光标附近弹出预览窗（悬停长文本时用；可以超出岛体）。 */
export async function showClipboardPreview(
  text: string,
  meta: string,
  image: string | null = null
): Promise<void> {
  try {
    await cmd("clipboard_preview", { text, meta, image, theme: useSettings.getState().settings.theme });
  } catch {
    // 已由 cmd() 记进开发者页日志
  }
}

/**
 * 复制/粘贴后的小提示（复用预览窗，2.5 秒自动收起）。
 *
 * 出现在鼠标旁而不是岛内：粘贴往往发生在别的应用里，那时岛可能是收起的。
 */
/**
 * 鼠标旁的小提示窗（不经岛）。
 *
 * 粘贴会把焦点交给目标窗口，岛这时可能已经收起/在别的应用后面，
 * 岛内的提醒层看不见 —— 粘贴的提示固定走这个贴着光标的窗。
 */
export async function showClipboardPopupToast(
  title: string,
  text: string,
  image?: string | null
) {
  try {
    await cmd("clipboard_popup_toast", {
      title,
      text,
      image: image ?? null,
      theme: useSettings.getState().settings.theme,
    });
  } catch {
    /* 只是提示，失败不影响粘贴本身 */
  }
}

export async function showClipboardToast(
  title: string,
  text: string,
  image: string | null = null
): Promise<void> {
  try {
    // 提示样式由设置决定：
    // - `notice`：岛内「新通知提醒」层（短暂展开岛显示内容）
    // - `popup`：鼠标旁 2.5 秒悬浮小窗（不碰岛）
    //
    // `notice` 改成**同进程直投**（`pushClipToast`），不再绕
    // `invoke → Rust emit → 岛 listen` 那圈 IPC：那圈任何一环静默失败，
    // 用户看到的就是「完全没有提示」，而这里一进一出不可能丢。
    const mode = useSettings.getState().settings.clipboardToastMode;
    if (mode === "popup") {
      await cmd("clipboard_popup_toast", { title, text, image, theme: useSettings.getState().settings.theme });
      return;
    }
    pushClipToast(title, text, image);
  } catch {
    // 日志已记，提示失败不该打断复制/粘贴本身
  }
}

export async function hideClipboardPreview(): Promise<void> {
  try {
    await cmd("clipboard_preview_hide");
  } catch {
    // 预览窗可能根本还没建过，忽略。
  }
}

/** 把一段文字直接「打」进当前焦点窗口（符号面板：不碰剪贴板）。 */
export async function typeClipboardText(text: string): Promise<void> {
  await cmd("clipboard_type_text", { text });
}

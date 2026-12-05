/** 设置：剪切板页（en）。key 前缀 settings.clipboard */
import type { Dict } from "../../types";

export const clipboard: Dict = {
  "settings.clipboard.history": "Clipboard history",
  "settings.clipboard.enable": "Enable clipboard history",
  "settings.clipboard.enableHint":
    "Record copied text, images and file paths. Stored locally only; nothing is uploaded. Off by default.",
  "settings.clipboard.captureFiles": "Record file and folder paths",
  "settings.clipboard.captureFilesHint": "Only the paths are stored, never the file contents.",
  "settings.clipboard.captureRichText": "Record rich text",
  "settings.clipboard.captureRichTextHint":
    "Keeps the HTML source and a plain-text copy, so pasting into a plain editor never drops text.",
  "settings.clipboard.dedupe": "Merge consecutive copies",
  "settings.clipboard.dedupeHint":
    "Copying the same thing again moves it to the top and bumps its use count instead of adding a new row.",
  "settings.clipboard.ignorePasswordManagers": "Ignore password managers",
  "settings.clipboard.ignorePasswordManagersHint":
    "Nothing copied from 1Password, Bitwarden, KeePass and friends is recorded.",
  "settings.clipboard.winVShortcut": "Open clipboard with Win+V",
  "settings.clipboard.winVShortcutHint":
    "Pressing Win+V opens the island's clipboard page; pressing it again returns to where you were. While on, the system clipboard history (Win+V) no longer appears.",
  "settings.clipboard.excludeApps": "Also exclude these apps",
  "settings.clipboard.excludeAppsHint":
    "Executable names or window-title fragments, comma separated. This app is always excluded.",
  "settings.clipboard.excludeAppsPlaceholder": "e.g. wechat.exe, Slack",
  "settings.clipboard.storage": "Storage",
  "settings.clipboard.recent": "Recent entries",
  "settings.clipboard.recentHint": "The last 10 entries, so you can confirm capture works.",
  "settings.clipboard.recentEmpty": "Nothing recorded yet. Turn the switch on, then copy something.",
  "settings.clipboard.recentDisabled": "The master switch is off, so nothing new is captured.",
  "settings.clipboard.statsLine": "{total} entries · {size} of image attachments",
  "settings.clipboard.dbPath": "Database: {path}",
  "settings.clipboard.openFolder": "Open folder",
  "settings.clipboard.kindText": "Text",
  "settings.clipboard.kindRichText": "Rich text",
  "settings.clipboard.kindImage": "Image",
  "settings.clipboard.kindFile": "File",
  "settings.clipboard.kindCode": "Code",
  "settings.clipboard.clear": "Clear history",
  "settings.clipboard.clearHint": "Pinned and tagged entries are kept",
  "settings.clipboard.clearTitle": "Clear clipboard history?",
  "settings.clipboard.clearBody":
    "Every entry that is neither pinned nor tagged is deleted; pinned and tagged ones stay. This cannot be undone.",
  "settings.clipboard.clearConfirm": "Clear",
  "settings.clipboard.cancel": "Cancel",
  "settings.clipboard.cleared": "Cleared",
  "settings.clipboard.deleted": "Deleted",
  "settings.clipboard.importTiezTitle": "Import from TieZ",
  "settings.clipboard.importTiezHint":
    "Copies entries, tags and images out of TieZ's database into ours. TieZ's file is opened read-only, so it stays untouched — after importing you can edit everything normally.",
  "settings.clipboard.importTiez": "Import",
  "settings.clipboard.importing": "Importing…",
  "settings.clipboard.importDone": "Imported {imported}, skipped {skipped}",
  "settings.clipboard.importDetail": "Tags {tags} · images {files}",

  "settings.clipboard.behavior": "Recording behavior",
  "settings.clipboard.mergeDuplicates": "Merge duplicates",
  "settings.clipboard.mergeDuplicatesHint":
    "If the same content was captured before, move it to the top and add to its use count instead of storing a second copy.",
  "settings.clipboard.persistent": "Persistent storage",
  "settings.clipboard.persistentHint":
    "When off, quitting the app clears the history (for a leave-no-trace setup).",
  "settings.clipboard.maxEntries": "Entry limit",
  "settings.clipboard.maxEntriesHint":
    "Keep at most this many entries (0 = unlimited, max 99999). Oldest unpinned entries go first.",
  "settings.clipboard.deleteAfterPaste": "Delete after paste",
  "settings.clipboard.deleteAfterPasteHint": "Remove the entry from history once it's pasted.",
  "settings.clipboard.pinAfterPaste": "Pin after paste",
  "settings.clipboard.pinAfterPasteHint": "Moves the item to the first row below your pinned ones — it is not marked as pinned. Ctrl+V in the page pastes that same item.",

  "settings.clipboard.shortcut": "Shortcut",
  "settings.clipboard.accelerator": "Open clipboard",
  "settings.clipboard.acceleratorHint":
    "Any Ctrl / Alt / Shift / Win combo, e.g. Ctrl+Space or Alt+V. Takes effect immediately.",

  "settings.clipboard.exportTiez": "Export",
  "settings.clipboard.exportTiezHint":
    "Create a database TieZ can open directly (entries, tags and images) inside the clipboard folder. Existing files are never overwritten.",
  "settings.clipboard.exporting": "Exporting…",
  "settings.clipboard.exportDone": "Exported {count} entries",

  // Toast
  "settings.clipboard.toastTitle": "Toast",
  "settings.clipboard.notifyCopy": "Notify on copy/paste",
  "settings.clipboard.notifyCopyHint":
    "Also show a toast when you copy in another app (captured into history) or press Ctrl+V there. Off by default; only copies from the clipboard page are announced when off.",
  "settings.clipboard.toastMode": "Toast style",
  "settings.clipboard.toastModeHint":
    "Notice: brief island expansion showing the content; Popup: a small window near the cursor for 2.5s.",
  "settings.clipboard.toastModeNotice": "Notice",
  "settings.clipboard.soundTitle": "Sound",
  "settings.clipboard.soundEnabled": "Play a sound on copy / paste",
  "settings.clipboard.soundEnabledHint": "Uses the same sound library as notifications; pick one here or mute it.",
  "settings.clipboard.soundLabel": "Sound",
  "settings.clipboard.toastModePopup": "Popup",};

/** 设置：快捷键（en）。key 前缀 settings.shortcuts */
import type { Dict } from "../../types";

export const shortcuts: Dict = {
  "settings.shortcuts.title": "Shortcuts",
  "settings.shortcuts.quit": "Quit app",
  "settings.shortcuts.toggle": "Hide / show island",
  "settings.shortcuts.hint": "Click a key box, then press a new combo (at least one modifier). Esc cancels.",
  "settings.shortcuts.recording": "Press a new combo…",
  "settings.shortcuts.distinguishSide": "Distinguish left/right modifiers",
  "settings.shortcuts.distinguishSideHint":
    "When on, Ctrl / Alt / Shift / Win are distinguished by side; existing shortcuts use the left key",
  "settings.shortcuts.errorTitle": "Hotkey registration failed",
  "settings.shortcuts.search": "Search by name or shortcut",
  "settings.shortcuts.searchEmpty": "No matching shortcuts",
  "settings.shortcuts.clipboard": "Open clipboard",
  "settings.shortcuts.clipboardHint":
    "Ctrl + Space: press once to open the island's clipboard page, press again to go back. It works even when Win+V is off.",
  "settings.shortcuts.clipboardKey": "Clipboard",
};

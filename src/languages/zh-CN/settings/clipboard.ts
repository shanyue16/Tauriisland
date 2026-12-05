/** 设置：剪切板页（zh-CN）。key 前缀 settings.clipboard */
import type { Dict } from "../../types";

export const clipboard: Dict = {
  "settings.clipboard.history": "剪贴板历史",
  "settings.clipboard.enable": "启用剪切板历史",
  "settings.clipboard.enableHint":
    "记录你复制过的文字、图片和文件路径，只存在本机，不上传。默认关闭。",
  "settings.clipboard.captureFiles": "记录文件和文件夹路径",
  "settings.clipboard.captureFilesHint": "复制文件时记下路径，不复制文件内容。",
  "settings.clipboard.captureRichText": "记录富文本",
  "settings.clipboard.captureRichTextHint":
    "保留 HTML 原文，同时存一份纯文本 —— 粘到纯文本编辑器里不会丢字。",
  "settings.clipboard.dedupe": "连续复制时合并",
  "settings.clipboard.dedupeHint":
    "同一内容反复复制不会堆成十几行，而是挪到最前面并累加使用次数。",
  "settings.clipboard.ignorePasswordManagers": "忽略密码管理器",
  "settings.clipboard.ignorePasswordManagersHint":
    "1Password、Bitwarden、KeePass 等应用里复制的内容不记录。",
  "settings.clipboard.winVShortcut": "用 Win+V 打开剪贴板",
  "settings.clipboard.winVShortcutHint":
    "按一次打开岛上的剪贴板页，再按一次回到原来的界面。打开后系统自带的 Win+V 剪贴板历史不再弹出。",
  "settings.clipboard.excludeApps": "额外排除的应用",
  "settings.clipboard.excludeAppsHint":
    "填可执行文件名或窗口标题片段，多个用逗号分隔；本程序自身始终排除。",
  "settings.clipboard.excludeAppsPlaceholder": "例如 wechat.exe, 微信",
  "settings.clipboard.storage": "存储位置",
  "settings.clipboard.recent": "最近记录",
  "settings.clipboard.recentHint": "这里是最近 10 条，用来确认采集是否正常。",
  "settings.clipboard.recentEmpty": "还没有记录。先打开上面的总开关，然后复制点什么。",
  "settings.clipboard.recentDisabled": "总开关关着，不会采集新内容。",
  "settings.clipboard.statsLine": "{total} 条 · 图片附件 {size}",
  "settings.clipboard.dbPath": "数据库：{path}",
  "settings.clipboard.openFolder": "打开文件夹",
  "settings.clipboard.kindText": "文本",
  "settings.clipboard.kindRichText": "富文本",
  "settings.clipboard.kindImage": "图片",
  "settings.clipboard.kindFile": "文件",
  "settings.clipboard.kindCode": "代码",
  "settings.clipboard.clear": "清空历史",
  "settings.clipboard.clearHint": "只清掉既未置顶、也没有标签的记录",
  "settings.clipboard.clearTitle": "清空剪切板历史？",
  "settings.clipboard.clearBody": "既未置顶、也没有标签的记录会全部删除；置顶与带标签的条目保留。此操作不可撤销。",
  "settings.clipboard.clearConfirm": "清空",
  "settings.clipboard.cancel": "取消",
  "settings.clipboard.cleared": "已清空",
  "settings.clipboard.deleted": "已删除",
  "settings.clipboard.importTiezTitle": "从 TieZ 导入",
  "settings.clipboard.importTiezHint":
    "把 TieZ 数据库里的条目、标签和图片拷进我们的库。TieZ 的文件是只读打开的，不会被动到；导入之后这些条目归我们管，可以随便编辑。",
  "settings.clipboard.importTiez": "导入",
  "settings.clipboard.importing": "导入中…",
  "settings.clipboard.importDone": "导入 {imported} 条，跳过 {skipped} 条",
  "settings.clipboard.importDetail": "标签 {tags} 个 · 图片 {files} 个",

  // 行为
  "settings.clipboard.behavior": "记录行为",
  "settings.clipboard.mergeDuplicates": "重复内容合并",
  "settings.clipboard.mergeDuplicatesHint":
    "复制的内容以前记过（不限于连续复制）就把它挪到最前面并累加使用次数，而不是再存一份。",
  "settings.clipboard.persistent": "持久化存储",
  "settings.clipboard.persistentHint":
    "关掉时退出程序会清空历史（想「用完即走」就关）。",
  "settings.clipboard.maxEntries": "存储上限",
  "settings.clipboard.maxEntriesHint":
    "最多保留多少条（0 = 不限，最高 99999）。超出后从最旧的非置顶条目开始删。",
  "settings.clipboard.deleteAfterPaste": "粘贴后删除",
  "settings.clipboard.deleteAfterPasteHint": "粘贴完就把这条从历史里移除。",
  "settings.clipboard.pinAfterPaste": "粘贴后置顶",
  "settings.clipboard.pinAfterPasteHint": "粘贴完把它挪到「除置顶外的第一行」——不改它的置顶状态，只是排序往前。页内按 Ctrl+V 粘的也是这一条。",

  // 快捷键
  "settings.clipboard.shortcut": "快捷键",
  "settings.clipboard.accelerator": "打开剪贴板",
  "settings.clipboard.acceleratorHint":
    "支持 Ctrl / Alt / Shift / Win 组合，例如 Ctrl+Space、Alt+V。改完立即生效。",

  // 导出
  "settings.clipboard.exportTiez": "导出",
  "settings.clipboard.exportTiezHint":
    "在剪贴板目录下新建一份 TieZ 能直接打开的库（含条目、标签与图片），不会覆盖已有文件。",
  "settings.clipboard.exporting": "导出中…",
  "settings.clipboard.exportDone": "已导出 {count} 条",

  // 提示
  "settings.clipboard.toastTitle": "提示",
  "settings.clipboard.notifyCopy": "复制/粘贴时提示",
  "settings.clipboard.notifyCopyHint":
    "在其他应用里复制（被采集进历史）或在里面按 Ctrl+V 粘贴时也弹一下提示。默认关闭，关了只有从剪贴板页复制/粘贴才提示。",
  "settings.clipboard.toastMode": "提示样式",
  "settings.clipboard.toastModeHint":
    "通知提醒：短暂展开岛显示内容；悬浮小窗：在鼠标旁浮 2.5 秒，不碰岛。",
  "settings.clipboard.toastModeNotice": "通知提醒",
  "settings.clipboard.soundTitle": "提示音效",
  "settings.clipboard.soundEnabled": "复制/粘贴时播放提示音",
  "settings.clipboard.soundEnabledHint": "和通知提示音同一套素材，可在这里单独指定或静音。",
  "settings.clipboard.soundLabel": "提示音",
  "settings.clipboard.toastModePopup": "悬浮小窗",};

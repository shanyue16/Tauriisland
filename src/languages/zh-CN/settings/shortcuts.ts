/** 设置：快捷键（zh-CN）。key 前缀 settings.shortcuts */
import type { Dict } from "../../types";

export const shortcuts: Dict = {
  "settings.shortcuts.title": "快捷键",
  "settings.shortcuts.quit": "退出应用",
  "settings.shortcuts.toggle": "隐藏 / 显示灵动岛",
  "settings.shortcuts.hint": "点击键位框后按下新的组合键（至少带一个修饰键），Esc 取消",
  "settings.shortcuts.recording": "按下新的组合键…",
  "settings.shortcuts.distinguishSide": "区分左右修饰键",
  "settings.shortcuts.distinguishSideHint":
    "开启后 Ctrl / Alt / Shift / Win 区分左右；已有快捷键按左键处理",
  "settings.shortcuts.errorTitle": "快捷键注册失败",
  "settings.shortcuts.search": "搜索名称或快捷键",
  "settings.shortcuts.searchEmpty": "没有匹配的快捷键",
  "settings.shortcuts.clipboard": "打开剪贴板",
  "settings.shortcuts.clipboardHint":
    "Ctrl + 空格：按一次打开岛上的剪贴板页，再按一次回到原来的界面。它和 Win+V 是两条独立通路，Win+V 关着时可以用它。",
  "settings.shortcuts.clipboardKey": "剪贴板",
};

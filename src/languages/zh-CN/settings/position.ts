/** 设置：位置（zh-CN）。key 前缀 settings.position */
import type { Dict } from "../../types";

export const position: Dict = {
  "settings.position.title": "位置",
  "settings.position.islandStyle": "岛样式",
  "settings.position.styleFloating": "悬浮胶囊",
  "settings.position.styleFloatingHint": "四角全圆，离屏幕顶边有间距",
  "settings.position.styleDocked": "贴边挂角",
  "settings.position.styleDockedHint": "顶部直角，紧贴屏幕顶边",
  "settings.position.horizontal": "水平位置",
  "settings.position.horizontalLeft": "靠左",
  "settings.position.horizontalCenter": "居中",
  "settings.position.horizontalRight": "靠右",
  "settings.position.offsetX": "水平微调",
  "settings.position.offsetXMin": "左 200px",
  "settings.position.offsetXMax": "右 200px",
  "settings.position.offsetY": "垂直微调",
  "settings.position.offsetYMin": "贴顶（默认 8px 间距）",
  "settings.position.offsetYMax": "下移 200px",
  "settings.position.dockedHint": "贴边挂角形态贴住屏幕顶边，不受垂直微调影响（该项对它无效）",
  "settings.position.reset": "微调归零",
  "settings.position.sectionOffset": "偏移微调",
  "settings.position.monitors": "显示的显示器",
  "settings.position.monitorsHint": "不选 = 跟随岛当前所在的显示器；选中几台就在几台上各显示一个岛",
  "settings.position.monitorsEmpty": "无法枚举显示器",
  "settings.position.monitorsPrimary": "主屏",
  "settings.position.monitorsInternal": "内部显示器",
  "settings.position.primaryMonitor": "主岛所在显示器",
  "settings.position.primaryMonitorFollow": "跟随当前显示器",
  "settings.position.primaryMonitorHint":
    "选中的这块屏放主岛（快捷键、系统通知、提示音都归它），其余选中的显示器依次放副岛",
};

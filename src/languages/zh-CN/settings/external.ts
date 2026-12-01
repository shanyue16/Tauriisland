/** 设置：外部链接（zh-CN）。key 前缀 settings.external */
import type { Dict } from "../../types";

export const external: Dict = {
  "settings.external.title": "外部链接",
  "settings.external.hint": "这些接口由本机的第三方程序提供，地址与超时按自己的环境调整",
  "settings.external.bridgeTitle": "HTTP 回环桥",
  "settings.external.bridgeLabel": "启用",
  "settings.external.bridgeHint":
    "启用后外部应用可通过本地 HTTP 接口推送通知，默认只留在岛内；请求体传 system_notification: true 才会同时弹系统通知（不受「通知 → 发送通知」开关限制）",
  "settings.external.bridgeEndpoint": "接口地址",
  "settings.external.bridgeCopyEndpoint": "复制地址",
  "settings.external.bridgeToken": "Token",
  "settings.external.bridgeCopyToken": "复制 Token",
  "settings.external.bridgeRegenerate": "重新生成",
  "settings.external.bridgeRegenerateConfirm":
    "重新生成后旧 Token 立即失效，已配置好的外部程序需要改用新 Token。继续？",
  "settings.external.bridgeRegenerated": "已重新生成",
  "settings.external.bridgeCopied": "已复制",
  "settings.external.bridgeNoToken": "未启动",
  "settings.external.bridgeRunning": "运行中，当前 {count} 条通知",
};

/** 设置：外部链接（en）。key 前缀 settings.external */
import type { Dict } from "../../types";

export const external: Dict = {
  "settings.external.title": "External links",
  "settings.external.hint": "These endpoints come from local third-party apps; adjust addresses and timeouts for your setup",
  "settings.external.bridgeTitle": "HTTP loopback bridge",
  "settings.external.bridgeLabel": "Enable",
  "settings.external.bridgeHint":
    "When enabled, external apps can push notifications through the local HTTP API. Send system_notification: false to keep them inside the island; also turn on System notifications to show them in the Windows notification center.",
  "settings.external.bridgeEndpoint": "Endpoint",
  "settings.external.bridgeCopyEndpoint": "Copy endpoint",
  "settings.external.bridgeToken": "Token",
  "settings.external.bridgeCopyToken": "Copy Token",
  "settings.external.bridgeRegenerate": "Regenerate",
  "settings.external.bridgeRegenerateConfirm":
    "Regenerating invalidates the old Token immediately; any app already configured must switch to the new one. Continue?",
  "settings.external.bridgeRegenerated": "Regenerated",
  "settings.external.bridgeCopied": "Copied",
  "settings.external.bridgeNoToken": "Not running",
  "settings.external.bridgeRunning": "Running, {count} notifications",
};

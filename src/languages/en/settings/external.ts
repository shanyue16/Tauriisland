/** 设置：外部链接（en）。key 前缀 settings.external */
import type { Dict } from "../../types";

export const external: Dict = {
  "settings.external.title": "External links",
  "settings.external.hint": "These endpoints come from local third-party apps; adjust addresses and timeouts for your setup",
  "settings.external.bridgeTitle": "HTTP loopback bridge",
  "settings.external.bridgeLabel": "Enable",
  "settings.external.bridgeHint":
    "When enabled, external apps can push notifications through the local HTTP API; they stay inside the island by default. Send system_notification: true to also show a Windows toast (not affected by the System notifications setting).",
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

import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installDevGuards } from "./config/devOptions";
import { initAmllInfoResponder } from "./services/lyricSourceInfo";
import "./index.css";

// 开发期守卫（右键菜单等），正式版内部直接 return
installDevGuards();

// 设置页打开时会问一次「当前命中的 AMLL 歌词」；取过歌词的窗口用本窗口缓存回应。
// 每个窗口（主窗、设置、各岛）都会装这个监听，没有取过歌词的窗口不答。
void initAmllInfoResponder().catch(() => {});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

/** zh-CN 字典：按页面拆分的模块在这里合并 */
import type { Dict } from "../types";
import { common } from "./common";
import { pages } from "./pages";
import { time } from "./time";
import { calendar } from "./calendar";
import { schedule } from "./schedule";
import { weather } from "./weather";
import { music } from "./music";
import { notification } from "./notification";
import { clipboardPage } from "./clipboard";
import { settings } from "./settings";

export const zhCN: Dict = {
  ...common,
  ...pages,
  ...time,
  ...calendar,
  ...schedule,
  ...weather,
  ...music,
  ...notification,
  ...clipboardPage,
  ...settings,
};

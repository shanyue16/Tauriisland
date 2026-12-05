/** 设置：按页拆分的字典，合并成 settings.* 命名空间 */
import type { Dict } from "../../types";
import { shell } from "./shell";
import { appearance } from "./appearance";
import { position } from "./position";
import { interaction } from "./interaction";
import { shortcuts } from "./shortcuts";
import { content } from "./content";
import { music } from "./music";
import { clipboard } from "./clipboard";
import { notification } from "./notification";
import { advanced } from "./advanced";
import { external } from "./external";
import { experimental } from "./experimental";
import { developer } from "./developer";
import { about } from "./about";

export const settings: Dict = {
  ...shell,
  ...appearance,
  ...position,
  ...interaction,
  ...shortcuts,
  ...content,
  ...music,
  ...clipboard,
  ...notification,
  ...advanced,
  ...external,
  ...experimental,
  ...developer,
  ...about,
};

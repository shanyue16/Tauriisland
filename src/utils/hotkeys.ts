/**
 * 全局快捷键的文本工具：录制、显示、注册前归一化。
 *
 * 存储格式与 Rust `src-tauri/src/hotkeys.rs` 的 `parse_combo` 对齐：
 * - 不区分左右（默认）：`Alt+Shift+Z`、`Ctrl+F1`
 * - 区分左右（设置 → 快捷键 → 区分左右修饰键）：`LCtrl+R`、`RAlt+F2`
 *
 * 关键规则（交接文档 §4）：开启后**已有**的 `Ctrl+X` 按左键处理——存储字符串不
 * 改写，只在显示与注册时把裸修饰键当成左键；关掉开关时反而把 L/R 前缀抹掉，
 * 让同一个键任意一侧都能触发。
 */

export type ModName = "ctrl" | "alt" | "shift" | "win";
export type ModSide = "L" | "R";
/** 录制时按下的修饰键实际是哪一侧；缺省按左键 */
export type ModSides = Partial<Record<ModName, ModSide>>;

const MOD_INFO: Record<ModName, { plain: string; code: string }> = {
  ctrl: { plain: "Ctrl", code: "Control" },
  alt: { plain: "Alt", code: "Alt" },
  shift: { plain: "Shift", code: "Shift" },
  win: { plain: "Win", code: "Meta" },
};

/** e.code → 修饰键 + 侧 */
const CODE_SIDE: Record<string, [ModName, ModSide]> = {
  ControlLeft: ["ctrl", "L"],
  ControlRight: ["ctrl", "R"],
  AltLeft: ["alt", "L"],
  AltRight: ["alt", "R"],
  ShiftLeft: ["shift", "L"],
  ShiftRight: ["shift", "R"],
  MetaLeft: ["win", "L"],
  MetaRight: ["win", "R"],
};

/** 从当前按住的物理键位码里推断修饰键的左右侧 */
export function sidesFromCodes(codes: Iterable<string>): ModSides {
  const sides: ModSides = {};
  for (const code of codes) {
    const hit = CODE_SIDE[code];
    if (hit) sides[hit[0]] = hit[1];
  }
  return sides;
}

/** 裸修饰键（不区分左右）的正则 */
const PLAIN_MOD = /^(ctrl|control|alt|shift|win|meta|super)$/i;
/** 带侧前缀的修饰键 */
const SIDED_MOD = /^([lr])(ctrl|control|alt|shift|win|meta|super)$/i;

/** 非字母数字键：`e.code` → 文本里用的键名 */
const NAMED_KEYS: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Escape: "Esc",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

/** 把一次按键事件组合成规范键位文本；不合法返回 null（继续等下一次按键） */
export function comboFromEvent(
  e: KeyboardEvent,
  sides: ModSides,
  distinguishSide: boolean
): string | null {
  const mods: string[] = [];
  /** 同一个修饰键只取一侧：区分左右时按实际按下的那一侧，否则用裸名 */
  const push = (name: ModName) => {
    const { plain } = MOD_INFO[name];
    if (!distinguishSide) {
      mods.push(plain);
      return;
    }
    mods.push(`${sides[name] ?? "L"}${plain}`);
  };
  if (e.altKey) push("alt");
  if (e.ctrlKey) push("ctrl");
  if (e.shiftKey) push("shift");
  if (e.metaKey) push("win");

  const letter = /^Key([A-Z])$/.exec(e.code);
  const digit = /^Digit([0-9])$/.exec(e.code);
  // F1–F24 与 Rust 的 `vk_for_name` 对齐（常用只有 F1–F12，但别把上限焊死）
  const fn = /^F([1-9]|1[0-9]|2[0-4])$/.exec(e.code);
  // Ctrl+Space 这类非字母主键：早先只认字母/数字/F 键，
  // 于是「改成别的键之后再也录不回 Ctrl+Space」——用户 2026-12-05 反馈。
  const named = NAMED_KEYS[e.code] ?? null;
  const main = letter?.[1] ?? digit?.[1] ?? fn?.[0] ?? named;
  if (!main || mods.length === 0) return null;
  // 只有 Shift 的组合不能注册：Shift+A 就是打大写 A，全局劫持会把用户字都吃掉
  if (mods.every((m) => m.toUpperCase().endsWith("SHIFT"))) return null;
  return [...mods, main].join("+");
}

/** 显示用：区分左右时把裸修饰键补成左键（存储值不变） */
export function displayHotkey(text: string, distinguishSide: boolean): string {
  if (!distinguishSide) return text;
  return text
    .split("+")
    .map((part) => {
      const token = part.trim();
      if (!PLAIN_MOD.test(token) || SIDED_MOD.test(token)) return part;
      const name = token.toLowerCase();
      const key: ModName =
        name === "ctrl" || name === "control"
          ? "ctrl"
          : name === "alt"
            ? "alt"
            : name === "shift"
              ? "shift"
              : "win";
      return `L${MOD_INFO[key].plain}`;
    })
    .join("+");
}

/**
 * 注册前归一化（Rust 不读设置，左右语义全由文本里的前缀决定）：
 * - 区分左右：裸修饰键 → 左键（旧配置的迁移规则）
 * - 不区分：L/R 前缀 → 裸修饰键（任意一侧都触发）
 */
export function normalizeHotkey(text: string, distinguishSide: boolean): string {
  if (distinguishSide) return displayHotkey(text, true);
  return text
    .split("+")
    .map((part) => {
      const token = part.trim();
      const hit = SIDED_MOD.exec(token);
      if (!hit) return part;
      const name = hit[2].toLowerCase();
      const key: ModName =
        name === "ctrl" || name === "control"
          ? "ctrl"
          : name === "alt"
            ? "alt"
            : name === "shift"
              ? "shift"
              : "win";
      return MOD_INFO[key].plain;
    })
    .join("+");
}

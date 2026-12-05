/**
 * URL 订阅日程（.ics 链接）的订阅表。
 *
 * 为什么不把「来源链接」直接写在事件上：同一个链接要记「上次同步时间」「是否自动重拉」
 * 「上次带来了哪些 uid」，这些都是订阅级的状态；塞进每条事件会重复 N 份，
 * 而且清理由远端删掉的事件时没有一处能算差集。
 */
import { create } from "zustand";
import { createDiskChannel } from "./disk";
import { encryptPassword } from "../services/caldav";

const STORE_FILE = "ics-subs.json";
const STORE_KEY = "subs";

const disk = createDiskChannel<IcsSubscription[]>(STORE_FILE, STORE_KEY);

/**
 * CalDAV 凭据。
 *
 * 密码只存 DPAPI 密文（`secret`，由 Rust 侧 `dpapi_protect` 生成，绑定当前
 * Windows 用户），订阅表里不出现明文。`password` 只是**旧版本数据的迁移通道**：
 * 读到明文就在设置页把它加密后覆盖掉，覆盖时这个字段自然消失。
 */
export interface IcsAuth {
  username: string;
  secret: string;
  password?: string;
}

export interface IcsSubscription {
  id: string;
  /** 规范化后的链接（webcal:// 已换成 https://）；CalDAV 订阅存的是日历集合 URL */
  url: string;
  /** 展示名：优先 X-WR-CALNAME / displayname，没有则取域名 */
  name: string;
  /** 每次打开日程页时重新拉取 */
  autoSync: boolean;
  /** 上次成功同步的时间（ISO），失败不更新 */
  lastSyncAt: string | null;
  /** 上次同步带来/更新过的事件 uid —— 远端删除后用来算差集 */
  uids: string[];
  /** 拉取方式：静态 .ics 链接，还是 CalDAV（PROPFIND + REPORT） */
  kind: "ics" | "caldav";
  /** 仅 CalDAV 需要；Basic 认证凭据（密码是 DPAPI 密文） */
  auth: IcsAuth | null;
}

export interface IcsSubsStore {
  subs: IcsSubscription[];
  loaded: boolean;
  load: () => Promise<void>;
  add: (input: {
    url: string;
    name: string;
    autoSync: boolean;
    kind?: "ics" | "caldav";
    auth?: IcsAuth | null;
  }) => string;
  update: (id: string, patch: Partial<Omit<IcsSubscription, "id">>) => void;
  remove: (id: string) => void;
  markSynced: (id: string, uids: string[], name?: string) => void;
}

function genId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `sub-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 兼容旧数据：`secret` 是密文，`password` 是待迁移的明文，两者至少有其一才算有凭据 */
function normalizeAuth(raw: unknown): IcsAuth | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as { username?: unknown; secret?: unknown; password?: unknown };
  if (typeof record.username !== "string" || !record.username) return null;
  const secret = typeof record.secret === "string" ? record.secret : "";
  const password = typeof record.password === "string" && record.password ? record.password : undefined;
  if (!secret && !password) return null;
  return password
    ? { username: record.username, secret, password }
    : { username: record.username, secret };
}

function normalize(raw: Partial<IcsSubscription>): IcsSubscription | null {
  if (!raw || typeof raw.url !== "string" || !raw.url.trim()) return null;
  const auth = normalizeAuth(raw.auth);
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : genId(),
    url: raw.url,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : raw.url,
    autoSync: Boolean(raw.autoSync),
    lastSyncAt: typeof raw.lastSyncAt === "string" ? raw.lastSyncAt : null,
    uids: Array.isArray(raw.uids) ? raw.uids.filter((uid): uid is string => typeof uid === "string") : [],
    kind: raw.kind === "caldav" && auth ? "caldav" : "ics",
    auth,
  };
}

export const useIcsSubsStore = create<IcsSubsStore>((set, get) => {
  /**
   * 每次写盘自增。`load()` 是异步读盘，读的过程中如果已经有 add/update/remove
   * 落过盘，读回来的就是旧快照 —— 直接 set 会把刚加的订阅冲掉（实测过一次：
   * 打开日程页触发的自动同步和「导入 CalDAV」同时发生，结果事件落进了
   * schedule.json，订阅却从这张表里消失）。
   */
  let commitCount = 0;

  function commit(next: IcsSubscription[]) {
    commitCount += 1;
    set({ subs: next });
    disk.write(next);
  }

  /**
   * 把遗留的明文密码换成 DPAPI 密文。
   *
   * 只在 `load` 之后跑一遍；某一项加密失败就保留明文原值（下次启动再试），
   * 不能因为加密失败就把用户保存的凭据删掉。
   */
  async function migrateLegacySecrets(subs: IcsSubscription[]): Promise<void> {
    const legacy = subs.filter((sub) => sub.auth?.password);
    if (legacy.length === 0) return;
    const migrated = new Map<string, IcsAuth>();
    for (const sub of legacy) {
      const plain = sub.auth?.password;
      if (!plain) continue;
      try {
        const secret = await encryptPassword(plain);
        migrated.set(sub.id, { username: sub.auth?.username ?? "", secret });
      } catch {
        // 保留原值，下次 load 再试
      }
    }
    if (migrated.size === 0) return;
    commit(
      get().subs.map((sub) => {
        const auth = migrated.get(sub.id);
        return auth ? { ...sub, auth } : sub;
      })
    );
  }

  return {
    subs: [],
    loaded: false,

    load: async () => {
      const snapshot = commitCount;
      try {
        const stored = ((await disk.read()) as Partial<IcsSubscription>[] | null) ?? [];
        // 读盘期间已经有人写过：内存里的比磁盘新，不能拿旧快照覆盖
        if (commitCount !== snapshot) {
          set({ loaded: true });
          return;
        }
        const subs = stored
          .map(normalize)
          .filter((item): item is IcsSubscription => item !== null);
        set({ subs, loaded: true });
        // 旧版本把密码明文写在订阅表里：读进来就换密文，再写回一次。
        // 放在 store 而不是设置页，是因为日程页的「自动重拉」也会读这张表——
        // 迁移晚一步，那边的同步就会因为拿不到明文而失败。
        await migrateLegacySecrets(subs);
      } catch {
        set({ loaded: true });
      }
    },

    add: ({ url, name, autoSync, kind = "ics", auth = null }) => {
      const id = genId();
      commit([...get().subs, { id, url, name, autoSync, lastSyncAt: null, uids: [], kind, auth }]);
      return id;
    },

    update: (id, patch) => {
      commit(get().subs.map((sub) => (sub.id === id ? { ...sub, ...patch } : sub)));
    },

    remove: (id) => {
      commit(get().subs.filter((sub) => sub.id !== id));
    },

    markSynced: (id, uids, name) => {
      const now = new Date().toISOString();
      commit(
        get().subs.map((sub) =>
          sub.id === id
            ? { ...sub, uids, lastSyncAt: now, name: name?.trim() || sub.name }
            : sub
        )
      );
    },
  };
});

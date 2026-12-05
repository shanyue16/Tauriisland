/**
 * 日程数据层（唯一权威）。
 *
 * - 持久化：tauri-plugin-store 的 schedule.json，键 "events"，200ms 去抖落盘。
 * - 读写全部经过这里；将来换 SQLite 只替换本文件，UI 不用动。
 * - 展开/单次改动的语义在 src/utils/recurrence.ts，本文件只负责存。
 */

import { create } from "zustand";
import { createDiskChannel } from "./disk";
import { broadcastIslandsSync } from "../services/islands";
import type {
  CalendarEvent,
  EventDraft,
  EventPatch,
  Occurrence,
  Recurrence,
} from "../types/schedule";
import { DEFAULT_REMINDER_MINUTES } from "../types/schedule";
import {
  endOfDay,
  expandEvent,
  startOfDay,
  toLocalDateKey,
  toLocalIso,
  withException,
  withoutException,
} from "../utils/recurrence";

const STORE_FILE = "schedule.json";
const STORE_KEY = "events";

const disk = createDiskChannel<CalendarEvent[]>(STORE_FILE, STORE_KEY);

function persist(events: CalendarEvent[]) {
  disk.write(events);
  // 同一份日程可能同时被多个岛窗口使用（提醒调度、设置页日历）：写完广播出去，
  // 别的窗口直接套用这份数据，不用等它下次读盘。
  void broadcastIslandsSync("schedule", JSON.stringify(events));
}

function genId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `evt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeEvent(raw: Partial<CalendarEvent>): CalendarEvent | null {
  if (!raw || typeof raw.start !== "string" || typeof raw.end !== "string") return null;
  const now = toLocalIso(new Date());
  return {
    id: raw.id ?? genId(),
    title: raw.title?.trim() || "未命名日程",
    start: raw.start,
    end: raw.end,
    allDay: Boolean(raw.allDay),
    location: raw.location,
    notes: raw.notes,
    reminderMinutes:
      raw.reminderMinutes === undefined ? DEFAULT_REMINDER_MINUTES : raw.reminderMinutes,
    alarmEnabled: raw.alarmEnabled ?? false,
    source: raw.source === "ics" ? "ics" : "manual",
    uid: raw.uid,
    recurrence: raw.recurrence ?? null,
    exceptions: Array.isArray(raw.exceptions) ? raw.exceptions : [],
    createdAt: raw.createdAt ?? now,
    updatedAt: raw.updatedAt ?? now,
  };
}

export interface ScheduleStore {
  events: CalendarEvent[];
  loaded: boolean;
  load: () => Promise<void>;

  createEvent: (draft: EventDraft) => CalendarEvent;
  /**
   * 整条事件改动。「整个系列」保存走这里（允许同时改 recurrence）；
   * 「仅本次」走 overrideOccurrence，不要用这个 —— 那会改掉整个系列。
   */
  updateEvent: (id: string, patch: EventPatch & { recurrence?: Recurrence | null }) => void;
  removeEvent: (id: string) => void;

  /** 只改这一次（写 override exception） */
  overrideOccurrence: (id: string, occurrenceDate: string, patch: EventPatch) => void;
  /** 取消这一次（写 cancel exception，等价 EXDATE） */
  cancelOccurrence: (id: string, occurrenceDate: string) => void;
  /** 恢复为系列默认（删掉 exception） */
  resetOccurrence: (id: string, occurrenceDate: string) => void;

  /** 导入 upsert：uid 命中则更新，否则新增 */
  upsertImported: (incoming: CalendarEvent[]) => { added: number; updated: number };

  /**
   * 删掉指定 uid 的导入事件（订阅重拉时，远端已删除的那些）。
   *
   * 只动 `source === "ics"` 且 uid 命中的事件 —— 用户手动建的同名日程不会误删。
   */
  removeImportedByUid: (uids: string[]) => number;

  /**
   * 收到别的岛广播来的整份日程（`islands://sync` topic=schedule）。
   *
   * 只更新内存、不再写盘 —— 发起方已经落过盘；两边都写会互相覆盖。
   */
  applyRemote: (raw: Partial<CalendarEvent>[]) => void;

  occurrencesInRange: (from: Date, to: Date) => Occurrence[];
  eventsOnDate: (date: Date) => Occurrence[];
  nextReminders: (now: Date, horizonMinutes: number) => Occurrence[];
}

function mapEvents(
  events: CalendarEvent[],
  id: string,
  fn: (event: CalendarEvent) => CalendarEvent
): CalendarEvent[] {
  let changed = false;
  const next = events.map((event) => {
    if (event.id !== id) return event;
    changed = true;
    const updated = fn(event);
    return { ...updated, updatedAt: toLocalIso(new Date()) };
  });
  return changed ? next : events;
}

export const useScheduleStore = create<ScheduleStore>((set, get) => ({
  events: [],
  loaded: false,

  load: async () => {
    try {
      const stored = ((await disk.read()) as Partial<CalendarEvent>[] | null) ?? [];
      const events = stored
        .map(normalizeEvent)
        .filter((item): item is CalendarEvent => item !== null);
      set({ events, loaded: true });
    } catch {
      set({ events: [], loaded: true });
    }
  },

  createEvent: (draft) => {
    const now = toLocalIso(new Date());
    const event: CalendarEvent = {
      ...draft,
      id: genId(),
      createdAt: now,
      updatedAt: now,
    };
    const events = [...get().events, event];
    set({ events });
    persist(events);
    return event;
  },

  updateEvent: (id, patch) => {
    const events = mapEvents(get().events, id, (event) => ({ ...event, ...patch }));
    set({ events });
    persist(events);
  },

  removeEvent: (id) => {
    const events = get().events.filter((event) => event.id !== id);
    set({ events });
    persist(events);
  },

  overrideOccurrence: (id, occurrenceDate, patch) => {
    const events = mapEvents(get().events, id, (event) =>
      withException(event, { occurrenceDate, action: "override", patch })
    );
    set({ events });
    persist(events);
  },

  cancelOccurrence: (id, occurrenceDate) => {
    const events = mapEvents(get().events, id, (event) =>
      withException(event, { occurrenceDate, action: "cancel" })
    );
    set({ events });
    persist(events);
  },

  resetOccurrence: (id, occurrenceDate) => {
    const events = mapEvents(get().events, id, (event) =>
      withoutException(event, occurrenceDate)
    );
    set({ events });
    persist(events);
  },

  upsertImported: (incoming) => {
    const byUid = new Map<string, CalendarEvent>();
    for (const event of get().events) {
      if (event.uid) byUid.set(event.uid, event);
    }
    let added = 0;
    let updated = 0;
    const next = [...get().events];
    for (const raw of incoming) {
      const normalized = normalizeEvent(raw);
      if (!normalized) continue;
      const existingIndex = normalized.uid ? next.findIndex((e) => e.uid === normalized.uid) : -1;
      if (existingIndex >= 0) {
        next[existingIndex] = {
          ...next[existingIndex],
          ...normalized,
          id: next[existingIndex].id,
          createdAt: next[existingIndex].createdAt,
        };
        updated++;
      } else {
        next.push(normalized);
        added++;
      }
    }
    set({ events: next });
    persist(next);
    return { added, updated };
  },

  removeImportedByUid: (uids) => {
    if (uids.length === 0) return 0;
    const drop = new Set(uids);
    const before = get().events.length;
    const events = get().events.filter(
      (event) => !(event.source === "ics" && event.uid !== undefined && drop.has(event.uid))
    );
    const removed = before - events.length;
    if (removed > 0) {
      set({ events });
      persist(events);
    }
    return removed;
  },

  applyRemote: (raw) => {
    const events = raw
      .map((item) => normalizeEvent(item))
      .filter((item): item is CalendarEvent => item !== null);
    set({ events, loaded: true });
  },

  occurrencesInRange: (from, to) => {
    const result: Occurrence[] = [];
    for (const event of get().events) {
      result.push(...expandEvent(event, from, to));
    }
    return result.sort((a, b) => a.start.getTime() - b.start.getTime());
  },

  eventsOnDate: (date) => get().occurrencesInRange(startOfDay(date), endOfDay(date)),

  /** 提醒调度用：now 之后 horizonMinutes 内要触发的 occurrence */
  nextReminders: (now, horizonMinutes) => {
    const horizon = new Date(now.getTime() + horizonMinutes * 60_000);
    return get()
      .occurrencesInRange(startOfDay(now), horizon)
      .filter((occ) => {
        if (occ.event.reminderMinutes === null) return false;
        const fireAt = occ.start.getTime() - occ.event.reminderMinutes * 60_000;
        return fireAt >= now.getTime() && fireAt <= horizon.getTime();
      });
  },
}));

export { toLocalDateKey };

//! 会话列表的差分器：微信与飞书共用的「什么时候才算有新消息」。
//!
//! 规则（来自 Atrium，见交接文档 §8.4）：
//! - 首轮只建基线 —— 否则第一次读取就把历史未读全弹一遍；
//! - 只有**未读数上升**才算新消息（已读、行消失、滚动加载都不算）；
//! - 免打扰会话不发；
//! - 新出现的行只进基线 —— 滚动会带出更早的会话，发出去就是一串假卡。

// Phase 4 接通知之前还没有调用方。
#![allow(dead_code)]

use std::collections::HashMap;

/// 差分器需要从一行里读到的三件事。
pub trait ChatSignal {
    /// 稳定标识（同一会话跨轮次不变）。
    fn key(&self) -> &str;
    /// 当前未读数。
    fn unread(&self) -> u32;
    /// 是否免打扰。
    fn muted(&self) -> bool;
}

/// 一条该发提醒的新消息。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change<T> {
    pub row: T,
    /// 本轮新增的未读数（`[4条]` 从 1 涨到 4，delta 就是 3）。
    pub delta: u32,
}

/// 跨轮次记住每一行的未读数，只在上升时产出事件。
#[derive(Debug)]
pub struct Delta<T> {
    known: HashMap<String, T>,
    primed: bool,
}

impl<T> Default for Delta<T> {
    fn default() -> Self {
        Self {
            known: HashMap::new(),
            primed: false,
        }
    }
}

impl<T: ChatSignal + Clone> Delta<T> {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂一轮快照，返回这一轮要提醒的行。
    pub fn observe(&mut self, rows: Vec<T>) -> Vec<Change<T>> {
        let mut out = Vec::new();

        if !self.primed {
            for row in rows {
                self.known.insert(row.key().to_string(), row);
            }
            self.primed = true;
            return out;
        }

        for row in rows {
            if let Some(prev) = self.known.get(row.key()) {
                if row.unread() > prev.unread() && !row.muted() {
                    out.push(Change {
                        delta: row.unread() - prev.unread(),
                        row: row.clone(),
                    });
                }
            }
            // 新出现的行（向上滚动加载更早的会话、或刚建的会话）不发提醒，只进基线。
            self.known.insert(row.key().to_string(), row);
        }

        out
    }

    pub fn is_primed(&self) -> bool {
        self.primed
    }

    pub fn len(&self) -> usize {
        self.known.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Debug, PartialEq, Eq)]
    struct Item {
        key: String,
        unread: u32,
        muted: bool,
    }

    impl ChatSignal for Item {
        fn key(&self) -> &str {
            &self.key
        }
        fn unread(&self) -> u32 {
            self.unread
        }
        fn muted(&self) -> bool {
            self.muted
        }
    }

    fn item(key: &str, unread: u32, muted: bool) -> Item {
        Item {
            key: key.into(),
            unread,
            muted,
        }
    }

    #[test]
    fn baseline_then_rise_only() {
        let mut delta: Delta<Item> = Delta::new();

        assert!(delta.observe(vec![item("a", 3, false)]).is_empty(), "首轮不发电");
        assert!(delta.is_primed());

        assert!(delta.observe(vec![item("a", 3, false)]).is_empty(), "没变不发");

        let fired = delta.observe(vec![item("a", 5, false)]);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].delta, 2);

        assert!(delta.observe(vec![item("a", 0, false)]).is_empty(), "未读下降不发");
        assert!(delta.observe(vec![item("a", 1, true)]).is_empty(), "免打扰不发");
    }

    #[test]
    fn new_rows_do_not_fire() {
        let mut delta: Delta<Item> = Delta::new();
        delta.observe(vec![item("a", 0, false)]);
        // 往上滚动会冒出更早的会话，这些不能当新消息
        assert!(delta.observe(vec![item("a", 0, false), item("b", 7, false)]).is_empty());
        assert_eq!(delta.len(), 2);
    }

    #[test]
    fn fired_row_carries_full_data() {
        let mut delta: Delta<Item> = Delta::new();
        delta.observe(vec![item("a", 1, false)]);
        let fired = delta.observe(vec![item("a", 2, false)]);
        assert_eq!(fired[0].row.key, "a");
        assert_eq!(fired[0].row.unread, 2);
    }
}

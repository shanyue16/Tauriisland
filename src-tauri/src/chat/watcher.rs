//! 会话列表的差分器：微信与飞书共用的「什么时候才算有新消息」。
//!
//! 规则（来自 Atrium `DiffWeChatRows`，见交接文档 §8.4）：
//! - 首轮只建基线 —— 否则第一次读取就把历史未读全弹一遍；
//! - 只有**未读数上升**才算新消息（已读、行消失、滚动加载都不算）；
//! - 免打扰会话不发；
//! - 新出现的行**只有落在列表最前面几行、且本身带未读**才算新消息 ——
//!   往上滚动会带出更早的会话，那些不能发（Atrium 同样是 `i < 3`）。

// Phase 4 接通知之前还没有调用方。

use std::collections::HashMap;

/// 新出现的一行最多允许排在前面第几行才当作「刚来的消息」。
///
/// 滚动加载带出来的旧会话出现在列表下方；真正的新会话会把未读顶到最上面。
/// 取 9 = 微信会话列表的第一页（置顶项也在第一页里），既覆盖置顶较多的用户，
/// 又能挡住往下滚动时翻出来的旧会话。
const NEW_ROW_TOP: usize = 9;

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

        for (index, row) in rows.into_iter().enumerate() {
            match self.known.get(row.key()) {
                Some(prev) => {
                    if row.unread() > prev.unread() && !row.muted() {
                        out.push(Change {
                            delta: row.unread() - prev.unread(),
                            row: row.clone(),
                        });
                    }
                }
                // 新会话：只有顶在列表最前面、且自带未读，才算刚来的一条。
                None => {
                    if index < NEW_ROW_TOP && row.unread() > 0 && !row.muted() {
                        out.push(Change {
                            delta: row.unread(),
                            row: row.clone(),
                        });
                    }
                }
            }
            self.known.insert(row.key().to_string(), row);
        }

        out
    }

        #[cfg(test)]
pub fn is_primed(&self) -> bool {
        self.primed
    }

        #[cfg(test)]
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
    fn new_row_at_top_fires() {
        let mut delta: Delta<Item> = Delta::new();
        delta.observe(vec![item("a", 0, false)]);
        // 真的有新消息的会话会被顶到最前面
        let fired = delta.observe(vec![item("b", 2, false), item("a", 0, false)]);
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].row.key, "b");
        assert_eq!(fired[0].delta, 2);
    }

    #[test]
    fn new_rows_below_first_page_do_not_fire() {
        let mut delta: Delta<Item> = Delta::new();
        let page: Vec<Item> = ["a", "b", "c", "d", "e", "f", "g", "h", "i"]
            .iter()
            .map(|k| item(k, 0, false))
            .collect();
        delta.observe(page.clone());
        // 往下滚动会冒出更早的会话，落在第一页（9 行）之后 → 不能当新消息
        let mut next = page;
        next.push(item("old", 7, false));
        let fired = delta.observe(next);
        assert!(fired.is_empty(), "滚动带出的旧会话不能发");
        assert_eq!(delta.len(), 10);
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

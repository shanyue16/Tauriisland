//! 飞书会话列表读取（Phase 3）。
//!
//! 数据源：主窗口（`Chrome_WidgetWin_1`）里的消息列表。飞书是 Electron/CEF，
//! 列表项是 `a11y_feed_card_item …` 这一类容器，一份会话由若干同级的文本节点
//! 组成（名字 / 标签 / 时间 / 摘要 / 未读角标），**没有 AutomationId、没有分行**，
//! 所以这里按「容器边界 + 文本顺序」重建每一行。
//!
//! 一行的结构（`Temp/feishu-tree.json` 实测）：
//!
//! ```text
//! [a11y_feed_card_item …]        ← 行容器，Name 为空
//!   [ud__avatar__image]          头像，Name 是一句提示语，要跳过
//!   (文本) 用户994557             ← 第 1 段文本 = 会话名
//!   [ud__tag …]                  可选标签容器（外部 / 机器人 / 官方 / 全员）
//!   (文本) 外部
//!   (文本) 11:13                  ← 时间
//!   (文本) ghhh                   ← 摘要（可能多段）
//!   (文本) 6                      ← 未读角标（纯数字，最后一段）
//! [a11y_feed_item_done]          ← 行结束标记
//! ```
//!
//! 已知缺口（Phase 4 再补）：飞书的免打扰只是一个无 Name 的图标节点，
//! 拿不到状态，所以这里的 `muted` 恒为 `false`。

// Phase 4 接通知之前还没有调用方。
#![allow(dead_code)]

use serde::Serialize;
use windows::Win32::UI::Accessibility::{IUIAutomation, IUIAutomationCacheRequest};

use super::uia::{self, Row, WindowInfo};

/// 行容器的类名前缀。
pub const CARD_CLASS: &str = "a11y_feed_card_item";

/// 行结束标记的类名前缀。
pub const CARD_END_CLASS: &str = "a11y_feed_item_done";

/// 主窗口类名。
pub const WINDOW_CLASS: &str = "Chrome_WidgetWin_1";

/// 一次最多取回多少节点。现在整窗口 284 个，留足余量。
const NODE_LIMIT: usize = 2048;

/// 一行会话。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct FeishuRow {
    /// 稳定标识：`标题#序号`（同名会话可能有多条，序号按列表顺序补）。
    pub key: String,
    pub title: String,
    /// 名字与时间之间的标签（外部 / 机器人 / 官方 / 全员），没有就是空。
    pub tag: String,
    pub preview: String,
    /// 时间原文（`11:13` / `11月26日` / `2024年9月26日`）。
    pub time: String,
    pub unread: u32,
    /// 飞书的免打扰状态读不到，恒为 false（见模块文档）。
    pub muted: bool,
}

/// 增量判定（与微信共用 `watcher`）。
pub use super::watcher::Delta as Watcher;

impl super::watcher::ChatSignal for FeishuRow {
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

// ── 解析 ────────────────────────────────────────────────────

/// 把整棵树的扁平节点表切成会话行。
pub fn parse_rows(nodes: &[Row]) -> Vec<FeishuRow> {
    let mut out = Vec::new();
    let mut segment: Vec<&Row> = Vec::new();
    let mut in_card = false;

    for node in nodes {
        if node.class_name.starts_with(CARD_CLASS) {
            // 上一行没等到结束标记就来了新行：先收掉上一行
            if in_card && !segment.is_empty() {
                push_row(&mut out, &segment);
            }
            segment.clear();
            in_card = true;
            segment.push(node);
            continue;
        }
        if !in_card {
            continue;
        }
        segment.push(node);
        if node.class_name.starts_with(CARD_END_CLASS) {
            push_row(&mut out, &segment);
            segment.clear();
            in_card = false;
        }
    }

    // 列表末尾被截断（最后一行还没等到结束标记）
    if !segment.is_empty() {
        push_row(&mut out, &segment);
    }

    // 同名会话补序号：`飞书用户` 可能出现多次，key 不能撞。
    let mut seen: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
    for row in &mut out {
        let counter = seen.entry(row.title.clone()).or_insert(0);
        *counter += 1;
        row.key = if *counter == 1 {
            row.title.clone()
        } else {
            format!("{}#{}", row.title, counter)
        };
    }

    out
}

fn push_row(out: &mut Vec<FeishuRow>, segment: &[&Row]) {
    // 标签是结构化的：`ud__tag` 容器后面紧跟的那段文本就是标签。
    // 光凭「名字和时间的中间那段」不够——像「👋 / 欢迎使用飞书云文档」这种
    // 两段文本的标题会被误判成标签。
    let mut tag_indexes = std::collections::HashSet::new();
    for (index, node) in segment.iter().enumerate() {
        if !node.class_name.contains("ud__tag") {
            continue;
        }
        let next = (index + 1..segment.len()).find(|&i| {
            !segment[i].raw_name.trim().is_empty() && !segment[i].class_name.contains("ud__tag")
        });
        if let Some(next) = next {
            tag_indexes.insert(next);
        }
    }

    let mut items: Vec<(usize, &str)> = Vec::new();
    for (index, node) in segment.iter().enumerate() {
        if is_avatar(node) {
            continue;
        }
        let text = node.raw_name.trim();
        if text.is_empty() {
            continue;
        }
        items.push((index, text));
    }

    let time_pos = items.iter().position(|(_, text)| looks_like_time(text));
    let (before, time, after): (&[(usize, &str)], String, &[(usize, &str)]) = match time_pos {
        Some(pos) => (&items[..pos], items[pos].1.to_string(), &items[pos + 1..]),
        None => (&items[..], String::new(), &items[items.len()..]),
    };

    let tag = before
        .iter()
        .filter(|(index, _)| tag_indexes.contains(index))
        .map(|(_, text)| *text)
        .collect::<Vec<_>>()
        .join(" ");
    let title = before
        .iter()
        .filter(|(index, _)| !tag_indexes.contains(index))
        .map(|(_, text)| *text)
        .collect::<Vec<_>>()
        .join(" ");

    if title.is_empty() {
        return;
    }

    // 末尾纯数字是未读角标；只有确实有时间、且角标在最后时才这么认。
    // 代价是「摘要正好是一个纯数字」的会话会被误读成未读，实际极少见。
    let mut preview: Vec<&str> = after.iter().map(|(_, text)| *text).collect();
    let mut unread = 0;
    if !preview.is_empty() {
        if let Some(last) = preview.last() {
            if let Some(count) = unread_badge(last) {
                unread = count;
                preview.pop();
            }
        }
    }

    out.push(FeishuRow {
        key: String::new(), // 由 parse_rows 统一补
        title,
        tag,
        preview: preview.join(" ").trim().to_string(),
        time,
        unread,
        muted: false,
    });
}

fn is_avatar(node: &Row) -> bool {
    node.class_name.contains("avatar") || node.class_name.contains("image")
}

/// 纯数字角标：`6` / `99+` / `12`。
fn unread_badge(text: &str) -> Option<u32> {
    let trimmed = text.trim();
    if let Some(digits) = trimmed.strip_suffix('+') {
        return digits.parse::<u32>().ok();
    }
    if trimmed.is_empty() || trimmed.len() > 3 {
        return None;
    }
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        return trimmed.parse::<u32>().ok();
    }
    None
}

/// 时间文本：`11:13` / `昨天` / `星期三` / `11月26日` / `2024年9月26日` / `9/30`。
fn looks_like_time(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() {
        return false;
    }
    if is_hhmm(text) {
        return true;
    }
    if matches!(text, "昨天" | "今天" | "前天") {
        return true;
    }
    if text
        .strip_prefix("星期")
        .map(|rest| matches!(rest, "一" | "二" | "三" | "四" | "五" | "六" | "日" | "天"))
        .unwrap_or(false)
    {
        return true;
    }
    // 11月26日 / 2024年9月26日
    if text.ends_with('日') && (text.contains('月') || text.contains('年')) {
        let digits_ok = text
            .chars()
            .filter(|c| !matches!(c, '年' | '月' | '日'))
            .all(|c| c.is_ascii_digit());
        if digits_ok && text.chars().any(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    // 9/30
    if let Some((left, right)) = text.split_once('/') {
        if !left.is_empty() && !right.is_empty() {
            return left.chars().all(|c| c.is_ascii_digit())
                && right.chars().all(|c| c.is_ascii_digit());
        }
    }
    false
}

fn is_hhmm(text: &str) -> bool {
    match text.find(':') {
        Some(index) if index == 1 || index == 2 => {
            let (hour, rest) = (&text[..index], &text[index + 1..]);
            !hour.is_empty()
                && hour.chars().all(|c| c.is_ascii_digit())
                && rest.len() == 2
                && rest.chars().all(|c| c.is_ascii_digit())
        }
        _ => false,
    }
}

// ── 读取 ────────────────────────────────────────────────────

/// 找飞书主窗口：类名 `Chrome_WidgetWin_1`、标题「飞书」、非本进程。
///
/// 不看可见性 —— 最小化/被遮挡时 UIA 树照样在；这也是本应用自己那个
/// `Chrome_WidgetWin_1` 窗口必须排除的原因（按 pid 排，不靠标题）。
pub fn find_window() -> Option<WindowInfo> {
    let me = std::process::id();
    let mut candidates: Vec<WindowInfo> = uia::enum_windows()
        .into_iter()
        .filter(|w| w.pid != me && w.class_name == WINDOW_CLASS && w.enabled && !w.hung)
        .filter(|w| w.title == "飞书" || w.title.starts_with("飞书"))
        .collect();
    candidates.sort_by_key(|w| -((w.width() as i64) * (w.height() as i64)));
    candidates.into_iter().next()
}

/// 在已初始化的 UIA 客户端上读一遍会话列表（调用方负责线程与 COM）。
pub fn read_rows(automation: &IUIAutomation, win: &WindowInfo) -> Result<Vec<FeishuRow>, String> {
    let truth = uia::true_condition(automation)?;
    let result = uia::query(automation, win, &truth, NODE_LIMIT)?;
    Ok(parse_rows(&result.rows))
}

/// 一轮读取的结果。`from_held` 表示这一轮是从扣住的元素刷新出来的，
/// 也就是「窗口已经不在树里了，但内容还在读」。
#[derive(Clone, Debug, Default)]
pub struct ReadOutcome {
    pub rows: Vec<FeishuRow>,
    pub from_held: bool,
}

/// 长生命周期的飞书读手：和微信一样，窗口被收起来之后靠**上一轮扣住的元素引用**
/// 继续 `BuildUpdatedCache`，而不是重新从窗口句柄枚举（那时树已经空了）。
///
/// 飞书目前没有「关到托盘」的实测样本，这里先按同一套机制做，抓不到就退回空集。
#[derive(Default)]
pub struct Reader {
    held: Vec<uia::HeldRow>,
    from_held: bool,
    /// 全程复用的活引用缓存请求（同微信：`BuildUpdatedCache` 要求元素保留活引用）。
    cache: Option<uia::CacheHandle>,
}

impl Reader {
    pub fn new() -> Self {
        Self::default()
    }

    fn cache_request(
        &mut self,
        automation: &IUIAutomation,
    ) -> Result<IUIAutomationCacheRequest, String> {
        if self.cache.is_none() {
            self.cache = Some(uia::CacheHandle::new_live(automation)?);
        }
        Ok(self
            .cache
            .as_ref()
            .map(|cache| cache.clone_request())
            .expect("刚填过"))
    }

    pub fn held_len(&self) -> usize {
        self.held.len()
    }

    pub fn is_from_held(&self) -> bool {
        self.from_held
    }

    /// 读一轮：能枚举就枚举（并更新扣住的元素），枚举不到就刷新扣住的元素。
    pub fn read(&mut self, automation: &IUIAutomation) -> Result<ReadOutcome, String> {
        let truth = uia::true_condition(automation)?;
        let cache = self.cache_request(automation)?;

        // 窗口还在、树还在：正常读，并把这一批元素扣下来。
        let live =
            find_window().map(|win| uia::query_live(automation, &win, &truth, NODE_LIMIT, &cache));
        if let Some(Ok(live)) = live {
            if live.total > 0 {
                self.held = live.held;
                self.from_held = false;
                return Ok(ReadOutcome {
                    rows: parse_rows(&live.rows),
                    from_held: false,
                });
            }
        }

        // 窗口没了（或树已拆）：拿上一轮扣住的元素刷新缓存。
        if self.held.is_empty() {
            self.from_held = false;
            return Ok(ReadOutcome::default());
        }
        let refreshed = uia::refresh_held(&mut self.held, &cache);
        self.from_held = !refreshed.is_empty();
        Ok(ReadOutcome {
            from_held: self.from_held,
            rows: parse_rows(&refreshed),
        })
    }
}

/// 读一次会话列表（自带 UIA 线程）。
pub fn snapshot() -> Result<Vec<FeishuRow>, String> {
    let win = find_window().ok_or_else(|| String::from("没找到飞书主窗口（Chrome_WidgetWin_1）"))?;
    uia::on_uia_thread(move |automation| read_rows(automation, &win))
}

// ── 自测 ────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn node(class: &str, name: &str) -> Row {
        Row {
            name: name.to_string(),
            raw_name: name.to_string(),
            automation_id: String::new(),
            class_name: class.to_string(),
            control_type: 50020,
        }
    }

    /// 实测结构：三行会话（含标签、纯数字角标、多段摘要）。
    fn real_sequence() -> Vec<Row> {
        vec![
            node("RootView", "飞书"),
            node("MultiWebView", "MultiWebView - messenger"),
            node("", "消息"),
            // 行 1：DM，有标签，有摘要
            node("a11y_feed_card_item _1e0a457 _2a5a61c", ""),
            node("ud__avatar__image", "要获取缺失的图片说明，请打开上下文菜单。"),
            node("", "用户994557"),
            node("ud__tag larkw-tag ud__tag-xs", ""),
            node("", "外部"),
            node("", "11:13"),
            node("", "ghhh"),
            node("a11y_feed_item_done", ""),
            node("", ""),
            // 行 2：机器人，摘要只有一段
            node("a11y_feed_card_item _1e0a457", ""),
            node("", "联系人助手"),
            node("ud__tag larkw-tag ud__tag-xs", ""),
            node("", "机器人"),
            node("", "00:29"),
            node("", "联系人申请"),
            node("a11y_feed_item_done", ""),
            // 行 3：只有时间和未读角标，没有摘要
            node("a11y_feed_card_item _1e0a457", ""),
            node("", "飞书用户2984LV"),
            node("", "00:26"),
            node("", "6"),
            node("a11y_feed_item_done", ""),
            // 行 4：群里 @ 的消息，摘要被拆成多段
            node("a11y_feed_card_item _1e0a457", ""),
            node("", "飞书用户2984LV的组织"),
            node("ud__tag larkw-tag ud__tag-xs", ""),
            node("", "全员"),
            node("", "11月26日"),
            node("", "飞书用户2984LV"),
            node("", ":"),
            node("", "1"),
            node("a11y_feed_item_done", ""),
            // 行 5：标题是「emoji + 文字」两段，没有 ud__tag，不能把第二段当标签
            node("a11y_feed_card_item _1e0a457 _4079b05", ""),
            node("", "👋"),
            node("", "欢迎使用飞书云文档"),
            node("", "2024年9月26日"),
            node("", "云文档助手: 查看上手指南"),
            node("a11y_feed_item_done", ""),
            // 行区之后的聊天面板节点，不该被算进任何一行
            node("chatMessages", ""),
            node("NewMessageContextMenuTrigger message-section-chat", ""),
        ]
    }

    #[test]
    fn parse_real_list() {
        let rows = parse_rows(&real_sequence());
        assert_eq!(rows.len(), 5, "应该切出 5 行，实际 {:?}", rows);

        assert_eq!(rows[0].title, "用户994557");
        assert_eq!(rows[0].tag, "外部");
        assert_eq!(rows[0].time, "11:13");
        assert_eq!(rows[0].preview, "ghhh");
        assert_eq!(rows[0].unread, 0);

        assert_eq!(rows[1].title, "联系人助手");
        assert_eq!(rows[1].tag, "机器人");
        assert_eq!(rows[1].preview, "联系人申请");

        assert_eq!(rows[2].title, "飞书用户2984LV");
        assert_eq!(rows[2].time, "00:26");
        assert_eq!(rows[2].unread, 6);
        assert_eq!(rows[2].preview, "", "只有角标时不该把角标当摘要");

        assert_eq!(rows[3].title, "飞书用户2984LV的组织");
        assert_eq!(rows[3].tag, "全员");
        assert_eq!(rows[3].time, "11月26日");
        assert_eq!(rows[3].unread, 1);
        assert_eq!(rows[3].preview, "飞书用户2984LV :");

        assert_eq!(rows[4].title, "👋 欢迎使用飞书云文档", "两段标题应拼在一起");
        assert_eq!(rows[4].tag, "", "没有 ud__tag 就不该有标签");
        assert_eq!(rows[4].time, "2024年9月26日");
        assert_eq!(rows[4].preview, "云文档助手: 查看上手指南");
    }

    #[test]
    fn keys_are_unique_even_for_same_title() {
        let mut nodes = Vec::new();
        for _ in 0..2 {
            nodes.push(node("a11y_feed_card_item", ""));
            nodes.push(node("", "同名会话"));
            nodes.push(node("", "10:00"));
            nodes.push(node("", "你好"));
            nodes.push(node("a11y_feed_item_done", ""));
        }
        let rows = parse_rows(&nodes);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].key, "同名会话");
        assert_eq!(rows[1].key, "同名会话#2");
    }

    #[test]
    fn time_texts_are_recognised() {
        for ok in ["11:13", "9:05", "昨天", "今天", "星期三", "11月26日", "2024年9月26日", "9/30"] {
            assert!(looks_like_time(ok), "应识别为时间：{ok}");
        }
        for bad in ["ghhh", "联系人申请", "外部", "6", "2024年", "[图片]"] {
            assert!(!looks_like_time(bad), "不该当成时间：{bad}");
        }
    }

    #[test]
    fn unread_badge_only_at_tail() {
        assert_eq!(unread_badge("6"), Some(6));
        assert_eq!(unread_badge("99+"), Some(99));
        assert_eq!(unread_badge("1234"), None);
        assert_eq!(unread_badge("你好"), None);
    }

    /// 真机：读一遍飞书列表，落盘 + 打印。
    ///
    /// ```
    /// cargo test --manifest-path E:\Project\Tauriisland\src-tauri\Cargo.toml --lib chat:: -- --include-ignored --nocapture
    /// ```
    #[test]
    #[ignore = "需要飞书在线；沙箱里 UIA 跨进程树遍历可能被阻断"]
    fn dump_live_feishu_rows() {
        let rows = snapshot().expect("读飞书会话列表失败");
        assert!(!rows.is_empty(), "一行都没读到");

        println!("\n=== 飞书会话 {} 行 ===", rows.len());
        for (index, row) in rows.iter().enumerate() {
            println!(
                "{:>2}. key={}\n    标签={} 未读={} 时间={}\n    摘要={}",
                index + 1,
                row.key,
                row.tag,
                row.unread,
                row.time,
                row.preview
            );
        }

        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("Temp")
            .join("feishu-rows.json");
        let json = serde_json::to_string_pretty(&rows).expect("序列化失败");
        std::fs::write(&path, json).expect("写文件失败");
        println!("\n已写入 {}", path.display());
    }
}

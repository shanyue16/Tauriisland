//! 常用应用图标：编译期内嵌 PNG，运行时包成 `data:image/png;base64,…`。
//!
//! 通知卡的图标位（`NotificationAlert.tsx` 里 accent 竖线**左侧**，32×32、圆角 8）
//! 只认 data URL —— 和 HTTP 桥的 `validate_icon` 是同一套契约。所以图标直接
//! `include_bytes!` 进二进制：不依赖微信/飞书装在哪个盘、也不在运行时读文件系统。
//!
//! 素材（2026-11-28 取自本机，均缩到 128×128 后入库）：
//! - `icons/apps/weixin.png` ← `C:\Program Files\Programs\Tencent\Weixin\Weixin.exe`
//!   的 256×256 jumbo 图标（`SHGetImageList(SHIL_JUMBO)`）；
//! - `icons/apps/feishu.png` ← `D:\Program Files\Feishu\icon.ico` 里第 0 项
//!   （原生 256×256 PNG）。
//!
//! 换图标：把新 PNG 覆盖到 `src-tauri/icons/apps/` 即可，文件名不要动。

use std::sync::LazyLock;

use base64::Engine;

/// 128×128 PNG 的 base64 大约 6–9 KB，远低于 `http_bridge::validate_icon` 的 64 KB 上限。
static WECHAT: LazyLock<String> = LazyLock::new(|| data_url(include_bytes!("../../icons/apps/weixin.png")));
static FEISHU: LazyLock<String> = LazyLock::new(|| data_url(include_bytes!("../../icons/apps/feishu.png")));

fn data_url(bytes: &'static [u8]) -> String {
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// 按来源取图标：`"wechat"` / `"feishu"`，其它来源返回 `None`（通知卡就不画图标位）。
pub fn for_source(source: &str) -> Option<String> {
    match source {
        "wechat" => Some(WECHAT.clone()),
        "feishu" => Some(FEISHU.clone()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_urls_are_well_formed() {
        for source in ["wechat", "feishu"] {
            let icon = for_source(source).expect("两个来源都应有图标");
            assert!(icon.starts_with("data:image/png;base64,"), "{source} 前缀不对");
            let payload = icon.split_once("base64,").unwrap().1;
            assert_eq!(payload.len() % 4, 0, "{source} 的 base64 长度必须是 4 的倍数");
            // HTTP 桥的上限是 64 000 字符；这里留一半余量。
            assert!(icon.len() < 32_000, "{source} 的图标太大：{} 字符", icon.len());
        }
    }

    #[test]
    fn unknown_source_has_no_icon() {
        assert!(for_source("http").is_none());
    }
}

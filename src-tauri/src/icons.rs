//! 标准 Windows 通知的**应用图标**解析。
//!
//! 通知本身只带 `AUMID`（`NotificationHandler.PrimaryId`），图标得自己找。两个来源：
//!
//! 1. `wpndatabase.db` 的 `HandlerAssets` 表，`AssetKey = 'IconUri'`
//!    —— ToastCollection 走这条（实测 Edge 扩展把 PNG 存在
//!    `ms-appdata:///local/ToastCollectionIcons/<guid>.png`）。
//! 2. `HKCU\Software\Classes\AppUserModelId\<aumid>` 的 `IconUri` 值
//!    —— 未打包应用（ToastNotificationManagerCompat 注册的）走这条，
//!    实测 Steam++ / Nutstore 指向 `%LOCALAPPDATA%\ToastNotificationManagerCompat\Apps\<guid>\Icon.png`。
//!
//! 拿到 URI 后**只接受 PNG 与内含 PNG 条目的 ICO**：这两种都能原样内嵌成 data URL，
//! 不需要 GDI 取图标、也不需要图像库编码。取不到就返回 `None` —— 前端不带图标位，
//! 版式自然回退，不留空框。exe/dll 形态的 `IconUri` 目前跳过（要 shell + WIC 才能转 PNG）。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use windows::core::PCWSTR;
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::System::Registry::{
    RegGetValueW, HKEY_CURRENT_USER, REG_ROUTINE_FLAGS, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
};

/// data URL 上限：通知卡片最多显示 128px，超过这个量级的一律不送（IPC 与内存都不划算）
const MAX_ICON_BYTES: usize = 48 * 1024;

/// 给一条 toast 找图标。`db_icon_uri` 来自 `HandlerAssets`，可为空。
pub fn for_toast(aumid: &str, db_icon_uri: &str) -> Option<String> {
    let db = db_icon_uri.trim();
    if !db.is_empty() {
        if let Some(url) = resolve_and_load(db, aumid) {
            return Some(url);
        }
    }

    let from_registry = registry_icon_uri(aumid)?;
    resolve_and_load(&from_registry, aumid)
}

fn resolve_and_load(uri: &str, aumid: &str) -> Option<String> {
    let path = resolve_uri(uri, aumid)?;
    load_icon(&path)
}

/// `HKCU\Software\Classes\AppUserModelId\<aumid>` 下的 `IconUri`。
///
/// 用 `RRF_RT_REG_EXPAND_SZ` 让系统替我们展开 `%LOCALAPPDATA%` 这类变量
/// （`RRF_NOEXPAND` 没给，所以 `REG_EXPAND_SZ` 会被展开）。
fn registry_icon_uri(aumid: &str) -> Option<String> {
    let aumid = aumid.trim();
    if aumid.is_empty() {
        return None;
    }

    let subkey = format!("Software\\Classes\\AppUserModelId\\{}", aumid);
    let subkey: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let value: Vec<u16> = "IconUri".encode_utf16().chain(std::iter::once(0)).collect();
    let flags = REG_ROUTINE_FLAGS(RRF_RT_REG_SZ.0 | RRF_RT_REG_EXPAND_SZ.0);

    let mut bytes: u32 = 0;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            PCWSTR(value.as_ptr()),
            flags,
            None,
            None,
            Some(&mut bytes),
        )
    };
    if status != ERROR_SUCCESS || bytes == 0 {
        return None;
    }

    let mut buf = vec![0u16; (bytes as usize).div_ceil(2) + 1];
    let mut bytes_out = (buf.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            PCWSTR(value.as_ptr()),
            flags,
            None,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            Some(&mut bytes_out),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }

    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let text = String::from_utf16_lossy(&buf[..end]);
    let text = text.trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// 各种 URI 形态 → 本地路径。认不出来返回 `None`（不猜）。
fn resolve_uri(uri: &str, aumid: &str) -> Option<PathBuf> {
    let uri = uri.trim();

    // ① 打包应用的本地数据目录：ms-appdata:///local/ToastCollectionIcons/<guid>.png
    if let Some(rest) = uri.strip_prefix("ms-appdata:///local/") {
        let pfn = aumid.split('!').next().unwrap_or("").trim();
        if pfn.is_empty() {
            return None;
        }
        let local = std::env::var_os("LOCALAPPDATA")?;
        let base = PathBuf::from(local).join("Packages").join(pfn).join("LocalState");
        return Some(base.join(url_decode(rest)));
    }
    // 其它 ms-appdata / ms-resource 形态不支持（要 Appx API 才能解析）
    if uri.starts_with("ms-") {
        return None;
    }

    // ② file:/ 与 file:/// 两种都见过（注册表里是单斜杠那种）
    if let Some(rest) = uri.strip_prefix("file:///") {
        let decoded = url_decode(rest);
        // file:///C:/x 会留下前导斜杠，去掉它才是盘符路径
        let trimmed = decoded.strip_prefix('/').unwrap_or(&decoded);
        return Some(PathBuf::from(trimmed.replace('/', "\\")));
    }
    if let Some(rest) = uri.strip_prefix("file:/") {
        let decoded = url_decode(rest);
        return Some(PathBuf::from(decoded.replace('/', "\\")));
    }
    if uri.starts_with("http://") || uri.starts_with("https://") {
        return None;
    }

    // ③ 普通路径（可能带 %VAR%）
    Some(PathBuf::from(expand_env(uri)))
}

/// 展开 `%NAME%` 形态的环境变量。没有变量时原样返回。
fn expand_env(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => {
                let name = &after[..end];
                match std::env::var(name) {
                    Ok(value) => out.push_str(&value),
                    Err(_) => {
                        out.push('%');
                        out.push_str(name);
                        out.push('%');
                    }
                }
                rest = &after[end + 1..];
            }
            None => {
                out.push('%');
                out.push_str(after);
                return out;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `%20` 这类百分号转义 → 原文。只处理 ASCII 段，非 ASCII 字节原样保留。
fn url_decode(input: &str) -> String {
    if !input.contains('%') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 读图标文件 → data URL。只认 PNG 与「含 PNG 条目的 ICO」。
fn load_icon(path: &Path) -> Option<String> {
    let data = std::fs::read(path).ok()?;
    if data.len() > MAX_ICON_BYTES {
        return None;
    }
    if data.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some(data_url(&data));
    }
    if data.starts_with(&[0, 0, 1, 0]) {
        let png = ico_png_entry(&data)?;
        if png.len() > MAX_ICON_BYTES {
            return None;
        }
        return Some(data_url(png));
    }
    None
}

/// ICO 里挑一张 PNG 编码的图（现代 ICO 常把 256×256 存成 PNG）。
///
/// 结构：6 字节头（reserved/type/count）+ 每项 16 字节目录 + 图像数据。
/// 只取宽度最大的那张 PNG；全是 BMP(DIB) 条目时返回 `None`（要 GDI 才能转 PNG）。
fn ico_png_entry(data: &[u8]) -> Option<&[u8]> {
    if data.len() < 6 {
        return None;
    }
    let count = u16::from_le_bytes([data[4], data[5]]) as usize;
    let mut best: Option<(u8, &[u8])> = None;

    for i in 0..count {
        let base = 6 + i * 16;
        if base + 16 > data.len() {
            break;
        }
        let width = data[base]; // 0 表示 256
        let size = u32::from_le_bytes([
            data[base + 8],
            data[base + 9],
            data[base + 10],
            data[base + 11],
        ]) as usize;
        let offset = u32::from_le_bytes([
            data[base + 12],
            data[base + 13],
            data[base + 14],
            data[base + 15],
        ]) as usize;
        if size == 0 || offset + size > data.len() {
            continue;
        }
        let entry = &data[offset..offset + size];
        if !entry.starts_with(&[0x89, b'P', b'N', b'G']) {
            continue;
        }
        // width 0 代表 256，比任何 1..=255 都大
        let width_rank = if width == 0 { u8::MAX } else { width };
        if best.map_or(true, |(w, _)| width_rank > w) {
            best = Some((width_rank, entry));
        }
    }

    best.map(|(_, bytes)| bytes)
}

fn data_url(bytes: &[u8]) -> String {
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_url_is_decoded() {
        let path = resolve_uri("file:/D:/Program%20Files/YunX-Desktop/YunX-Desktop.ico", "YunX.Desktop")
            .expect("应当解析出路径");
        assert_eq!(path.to_string_lossy(), "D:\\Program Files\\YunX-Desktop\\YunX-Desktop.ico");
    }

    #[test]
    fn triple_slash_file_url_drops_leading_slash() {
        let path = resolve_uri("file:///C:/icons/a.png", "x").expect("应当解析出路径");
        assert_eq!(path.to_string_lossy(), "C:\\icons\\a.png");
    }

    #[test]
    fn ms_appdata_maps_into_package_local_state() {
        let path = resolve_uri(
            "ms-appdata:///local/ToastCollectionIcons/a.png",
            "Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe!chrome-extension://abc/",
        )
        .expect("应当解析出路径");
        let text = path.to_string_lossy().replace('/', "\\");
        assert!(text.contains("Packages\\Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe\\LocalState"));
        assert!(text.ends_with("ToastCollectionIcons\\a.png"));
    }

    #[test]
    fn ms_resource_is_not_guessed() {
        assert!(resolve_uri("ms-resource:///Files/icon.png", "x").is_none());
    }

    #[test]
    fn env_vars_are_expanded() {
        let expanded = expand_env("%TEMP%\\a.png");
        assert!(!expanded.contains('%'), "应当已经展开: {}", expanded);
        assert_eq!(expand_env("no vars here"), "no vars here");
        assert_eq!(expand_env("%NOPE_NOT_SET%\\a"), "%NOPE_NOT_SET%\\a");
    }

    #[test]
    fn url_decode_handles_spaces() {
        assert_eq!(url_decode("a%20b"), "a b");
        assert_eq!(url_decode("plain"), "plain");
        assert_eq!(url_decode("bad%zz"), "bad%zz");
    }

    #[test]
    fn ico_with_png_entry_is_extracted() {
        // 造一个最小 ICO：16×16 的假 PNG 条目
        let png: Vec<u8> = [0x89, b'P', b'N', b'G', 1, 2, 3, 4].to_vec();
        let mut ico = vec![0u8, 0, 1, 0, 1, 0];
        ico.extend_from_slice(&[16, 16, 0, 0, 1, 0, 32, 0]);
        ico.extend_from_slice(&(png.len() as u32).to_le_bytes());
        ico.extend_from_slice(&22u32.to_le_bytes());
        let offset = ico.len();
        ico.extend_from_slice(&png);
        assert_eq!(offset, 22);

        let entry = ico_png_entry(&ico).expect("应当取出 PNG 条目");
        assert_eq!(entry, &png[..]);
    }

    #[test]
    fn ico_without_png_entry_is_rejected() {
        let mut ico = vec![0u8, 0, 1, 0, 1, 0];
        ico.extend_from_slice(&[16, 16, 0, 0, 1, 0, 32, 0]);
        ico.extend_from_slice(&4u32.to_le_bytes());
        ico.extend_from_slice(&22u32.to_le_bytes());
        ico.extend_from_slice(&[0x28, 0, 0, 0]); // BMP 头
        assert!(ico_png_entry(&ico).is_none());
    }

    /// 真机取证：列出当前 toast 各自的图标解析结果。
    /// `cargo test --lib icons -- --ignored --nocapture`
    #[test]
    #[ignore = "读本机 wpndatabase.db，需要在有通知的会话里跑"]
    #[allow(clippy::print_stdout)]
    fn dump_toast_icons() {
        let items = crate::notifications::list_notifications(30).expect("读取通知失败");
        println!("共 {} 条通知", items.len());
        for item in &items {
            println!(
                "{} | {} | icon={}",
                item.app_name,
                truncate(&item.app_id, 60),
                item.icon.as_ref().map_or("无".to_string(), |s| format!("{} 字符", s.len()))
            );
        }
    }

    fn truncate(text: &str, max: usize) -> String {
        if text.chars().count() <= max {
            text.to_string()
        } else {
            let head: String = text.chars().take(max).collect();
            format!("{}…", head)
        }
    }

    /// 手动排查某条通知的图标（AUMID 从环境变量传入，避免把本机数据写进测试）：
    /// `$env:ICON_PROBE_AUMID="Steam++.exe"; cargo test --lib icons -- --ignored --nocapture`
    #[test]
    #[ignore = "手动排查用：从 ICON_PROBE_AUMID 读 AUMID"]
    fn probe_aumid_icon() {
        let Ok(aumid) = std::env::var("ICON_PROBE_AUMID") else {
            println!("未设置 ICON_PROBE_AUMID，跳过");
            return;
        };
        let db_uri = std::env::var("ICON_PROBE_URI").unwrap_or_default();
        match for_toast(&aumid, &db_uri) {
            Some(url) => println!("{} -> 解析出 {} 字符的 data URL", aumid, url.len()),
            None => println!("{} -> 无图标", aumid),
        }
        let uri = registry_icon_uri(&aumid);
        println!("  注册表 IconUri = {:?}", uri);
        if let Some(uri) = uri {
            let path = resolve_uri(&uri, &aumid);
            println!("  解析成路径 = {:?}", path);
            if let Some(path) = path {
                match std::fs::read(&path) {
                    Ok(bytes) => println!(
                        "  文件存在 {} 字节，头部 {:02X?}",
                        bytes.len(),
                        &bytes[..4.min(bytes.len())]
                    ),
                    Err(e) => println!("  读文件失败: {}", e),
                }
            }
        }
    }
}

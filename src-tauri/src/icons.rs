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
use std::sync::LazyLock;

use base64::Engine as _;
use windows::core::PCWSTR;
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Registry::{
    RegGetValueW, HKEY_CURRENT_USER, REG_ROUTINE_FLAGS, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
};
use windows::Win32::UI::Shell::{
    SHGetFileInfoW, SHParseDisplayName, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
    SHGFI_PIDL,
};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};
use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;

/// data URL 上限：通知卡片最多显示 128px，超过这个量级的一律不送（IPC 与内存都不划算）
const MAX_ICON_BYTES: usize = 48 * 1024;

/// 给一条 toast 找图标。`db_icon_uri` 来自 `HandlerAssets`，可为空。
///
/// 三级回退：DB 的 IconUri → AUMID 注册表的 IconUri → 壳命名空间里的应用图标。
/// 前两条给的是文件/URI，第三条是兜底：任何在开始菜单里注册过 AUMID 的应用
/// （含 MSIX 打包的，如新版 Outlook）都能通过 `shell:AppsFolder\<aumid>` 取到 HICON。
pub fn for_toast(aumid: &str, db_icon_uri: &str) -> Option<String> {
    let db = db_icon_uri.trim();
    if !db.is_empty() {
        if let Some(url) = resolve_and_load(db, aumid) {
            return Some(url);
        }
    }

    if let Some(from_registry) = registry_icon_uri(aumid) {
        if let Some(url) = resolve_and_load(&from_registry, aumid) {
            return Some(url);
        }
    }

    icon_from_apps_folder(aumid)
}

/// Tauriisland **自己**的图标（本应用发出去的通知用）。
///
/// 本应用不注册 AUMID、也不往通知库写 `HandlerAssets`，三级回退对它一律落空，
/// 于是岛自己的提醒卡（日程 / 闹钟 / 测试通知）会没有图标。这里直接内嵌
/// 打包进 exe 的那张 128×128，判定只看 AUMID 里有没有 `tauriisland`
/// （Tauri 默认把 bundle identifier `com.tauriisland.app` 当 AUMID）。
static SELF_ICON: LazyLock<String> =
    LazyLock::new(|| data_url(include_bytes!("../icons/apps/tauriisland.png")));

pub fn for_self_app(app_id: &str) -> Option<String> {
    if app_id.to_ascii_lowercase().contains("tauriisland") {
        Some(SELF_ICON.clone())
    } else {
        None
    }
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
        if best.is_none_or(|(w, _)| width_rank > w) {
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

// ── 兜底：从壳命名空间取应用图标 ───────────────────────────────
//
// 很多应用（尤其 MSIX 打包的，比如新版 Outlook）既不在 `HandlerAssets` 里登记
// IconUri、也没有 `HKCU\...\AppUserModelId\<aumid>\IconUri`。但它们一定在开始菜单
// 里注册过 AUMID，于是 `shell:AppsFolder\<aumid>` 能解析出一个 shell 项，取它的
// HICON 即可 —— 这条路对 Win32 与 MSIX 都成立，不需要知道 exe 路径。

/// 32×32 的 HICON → data URL。
///
/// 自己编码 PNG（见 `encode_png_rgba`）：不接 WIC、不引入压缩库。**不要**改成 BMP ——
/// 32bpp BMP 的 alpha 在 Chromium 里会被忽略，透明区会渲染成黑底；而且 data URL 的
/// MIME 一旦与实际字节不符，浏览器会整张图都不画。
fn icon_from_apps_folder(aumid: &str) -> Option<String> {
    let aumid = aumid.trim();
    if aumid.is_empty() {
        return None;
    }

    // 壳命名空间（SHParseDisplayName / SHGetFileInfo）要求线程初始化过 COM。
    // 调用方可能在 tokio 的 blocking 线程上，未必初始化过 —— 自己兜住。
    let _com = ComGuard::new();

    let target = format!("shell:AppsFolder\\{}", aumid);
    let wide: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();

    let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
    unsafe {
        // 解析不出来（应用没注册、AUMID 拼错）就返回 None，不猜。
        SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None).ok()?;
    }
    if pidl.is_null() {
        return None;
    }

    let mut info = SHFILEINFOW::default();
    let flags = SHGFI_PIDL | SHGFI_ICON | SHGFI_LARGEICON;
    let ok = unsafe {
        SHGetFileInfoW(
            PCWSTR(pidl as *const u16),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            flags,
        )
    };
    unsafe { CoTaskMemFree(Some(pidl as *const core::ffi::c_void)) };

    if ok == 0 || info.hIcon.is_invalid() {
        return None;
    }

    let url = hicon_to_png_data_url(info.hIcon);
    unsafe { let _ = DestroyIcon(info.hIcon); };
    url
}

/// 只在本次调用真的初始化成功时才配对 `CoUninitialize`。
///
/// `CoInitializeEx` 返回 `S_OK` 表示这次初始化生效；`S_FALSE` 表示本线程早就初始化过
/// （不用也不能再 uninit）；`RPC_E_CHANGED_MODE` 表示已被别的 apartment 占用 —— 两种
/// 情况都照常往下走，只是不负责收尾。
struct ComGuard {
    initialized: bool,
}

impl ComGuard {
    fn new() -> Self {
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self {
            initialized: hr.0 == 0,
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            unsafe { CoUninitialize() };
        }
    }
}

/// HICON → PNG 的 data URL。
///
/// 为什么不用 BMP：32bpp BMP 的 alpha 通道在 Chromium 里会被忽略，透明像素直接
/// 变成黑底（用户实测 Outlook、Steam++ 都是黑方块）。BMP 还没有统一的透明约定，
/// 干脆自己编码 PNG —— zlib 用「stored」块（不压缩），省掉一个依赖。
fn hicon_to_png_data_url(icon: HICON) -> Option<String> {
    if icon.is_invalid() {
        return None;
    }

    let mut info = ICONINFO::default();
    unsafe { GetIconInfo(icon, &mut info).ok()? };
    let color = info.hbmColor;
    if color.is_invalid() {
        if !info.hbmMask.is_invalid() {
            unsafe { let _ = DeleteObject(HGDIOBJ(info.hbmMask.0)); };
        }
        return None;
    }

    let mut bmp = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            HGDIOBJ(color.0),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bmp as *mut _ as *mut core::ffi::c_void),
        )
    };
    if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
        unsafe {
            let _ = DeleteObject(HGDIOBJ(color.0));
            let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
        }
        return None;
    }

    let width = bmp.bmWidth as u32;
    let height = bmp.bmHeight as u32;
    // 超过 128×128 的一律不要：前端只画 32px，送大图既浪费 IPC 又要缩放。
    if width == 0 || height == 0 || width > 128 || height > 128 {
        unsafe {
            let _ = DeleteObject(HGDIOBJ(color.0));
            let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
        }
        return None;
    }

    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: height as i32, // 正数 = 自下而上
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let stride = width as usize * 4;
    let mut pixels = vec![0u8; stride * height as usize];

    let dc = unsafe { CreateCompatibleDC(None) };
    let copied = if dc.is_invalid() {
        0
    } else {
        let n = unsafe {
            GetDIBits(
                dc,
                color,
                0,
                height,
                Some(pixels.as_mut_ptr() as *mut core::ffi::c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        unsafe { let _ = DeleteDC(dc); };
        n
    };

    unsafe {
        let _ = DeleteObject(HGDIOBJ(color.0));
        let _ = DeleteObject(HGDIOBJ(info.hbmMask.0));
    }

    if copied == 0 {
        return None;
    }

    // 老式图标转出来的 32bpp 位图 alpha 可能全是 0，按全不透明处理，
    // 否则整张图在卡片上会是透明的（看不见）。
    let all_transparent = pixels.as_chunks::<4>().0.iter().all(|px| px[3] == 0);
    if all_transparent {
        for px in pixels.as_chunks_mut::<4>().0.iter_mut() {
            px[3] = 0xFF;
        }
    }

    // GetDIBits 给的是 BGRA 且自下而上，PNG 要 RGBA 且自上而下。
    let mut rgba = vec![0u8; stride * height as usize];
    for y in 0..height as usize {
        let src_row = (height as usize - 1 - y) * stride;
        let dst_row = y * stride;
        for x in 0..width as usize {
            let s = src_row + x * 4;
            let d = dst_row + x * 4;
            rgba[d] = pixels[s + 2];
            rgba[d + 1] = pixels[s + 1];
            rgba[d + 2] = pixels[s];
            rgba[d + 3] = pixels[s + 3];
        }
    }

    Some(data_url(&encode_png_rgba(width, height, &rgba)))
}

/// PNG（8 位 RGBA）编码。IDAT 用 zlib 的 stored 块：文件稍大一点（32×32 约 4.3 KB），
/// 但不用引入压缩库，也不用接 WIC。
fn encode_png_rgba(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let stride = width as usize * 4;
    let mut raw = Vec::with_capacity(height as usize * (1 + stride));
    for y in 0..height as usize {
        raw.push(0); // filter: None
        raw.extend_from_slice(&rgba[y * stride..(y + 1) * stride]);
    }

    let mut out = Vec::new();
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8bit、RGBA、无隔行
    png_chunk(&mut out, b"IHDR", &ihdr);

    png_chunk(&mut out, b"IDAT", &zlib_stored(&raw));
    png_chunk(&mut out, b"IEND", &[]);
    out
}

fn png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], body: &[u8]) {
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    let mut crc_input = Vec::with_capacity(4 + body.len());
    crc_input.extend_from_slice(kind);
    crc_input.extend_from_slice(body);
    out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
}

/// zlib 容器 + stored 块（RFC 1950 / 1951）。不压缩，但完全合法。
fn zlib_stored(raw: &[u8]) -> Vec<u8> {
    let mut out = vec![0x78, 0x01];
    if raw.is_empty() {
        out.extend_from_slice(&[1, 0x00, 0x00, 0xFF, 0xFF]);
    } else {
        let mut offset = 0;
        while offset < raw.len() {
            let end = (offset + 65535).min(raw.len());
            let chunk = &raw[offset..end];
            let last = end == raw.len();
            out.push(u8::from(last));
            let len = chunk.len() as u16;
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&(!len).to_le_bytes());
            out.extend_from_slice(chunk);
            offset = end;
        }
    }
    out.extend_from_slice(&adler32(raw).to_be_bytes());
    out
}

fn adler32(data: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_icon_is_recognised_by_bundle_id() {
        // Tauri 把 bundle identifier 当 AUMID；大小写与前后缀都要能命中。
        for id in ["com.tauriisland.app", "Tauriisland", "TAURIISLAND.exe"] {
            let url = for_self_app(id).unwrap_or_else(|| panic!("{id} 应当命中自有图标"));
            assert!(url.starts_with("data:image/png;base64,"), "必须是真 PNG 的 data URL");
        }
        assert!(for_self_app("com.tencent.xinWeChat").is_none());
        assert!(for_self_app("").is_none());
    }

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
            Some(url) => {
                println!(
                    "{} -> 解析出 {} 字符的 data URL，前缀 {}",
                    aumid,
                    url.len(),
                    &url[..url.find(',').map(|i| i.min(24)).unwrap_or(0)]
                );
                // 落盘一份原始图标，方便肉眼确认是不是真的应用图标
                if let Some((_, payload)) = url.split_once(',') {
                    use base64::Engine as _;
                    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(payload) {
                        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                            .parent()
                            .map(|p| p.join("Temp").join("icons-probe"));
                        if let Some(dir) = dir {
                            let _ = std::fs::create_dir_all(&dir);
                            let safe = aumid.replace([':', '/', '\\', '!'], "_");
                            let path = dir.join(format!("{}.bmp", safe));
                            let _ = std::fs::write(&path, &bytes);
                            println!(
                                "  已写出 {:?} ({} 字节)，头部 {:02X?}",
                                path,
                                bytes.len(),
                                &bytes[..8.min(bytes.len())]
                            );
                        }
                    }
                }
            }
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

    /// 手动排查壳命名空间取图标：打印每一步的 HRESULT / 返回值。
    /// `$env:ICON_PROBE_AUMID="..."; cargo test --lib icons -- --ignored --nocapture`
    #[test]
    #[ignore = "手动排查用：从 ICON_PROBE_AUMID 读 AUMID，打印壳取图标的每一步"]
    fn probe_shell_icon() {
        use windows::core::PCWSTR;
        use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
        use windows::Win32::UI::Shell::Common::ITEMIDLIST;
        use windows::Win32::UI::Shell::{
            SHGetFileInfoW, SHParseDisplayName, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_PIDL,
        };

        let Ok(aumid) = std::env::var("ICON_PROBE_AUMID") else {
            println!("未设置 ICON_PROBE_AUMID，跳过");
            return;
        };

        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        println!("CoInitializeEx = {:?}", hr);

        let target = format!("shell:AppsFolder\\{}", aumid);
        let wide: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
        let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
        let r = unsafe { SHParseDisplayName(PCWSTR(wide.as_ptr()), None, &mut pidl, 0, None) };
        println!("SHParseDisplayName({}) = {:?}, pidl null={}", target, r, pidl.is_null());

        if r.is_ok() && !pidl.is_null() {
            let mut info = SHFILEINFOW::default();
            let n = unsafe {
                SHGetFileInfoW(
                    PCWSTR(pidl as *const u16),
                    windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(0),
                    Some(&mut info),
                    std::mem::size_of::<SHFILEINFOW>() as u32,
                    SHGFI_PIDL | SHGFI_ICON | SHGFI_LARGEICON,
                )
            };
            println!("SHGetFileInfoW = {} hIcon invalid={}", n, info.hIcon.is_invalid());
            if !info.hIcon.is_invalid() {
                println!("icon -> {:?}", hicon_to_png_data_url(info.hIcon).map(|u| u.len()));
                unsafe { let _ = windows::Win32::UI::WindowsAndMessaging::DestroyIcon(info.hIcon); };
            }
            unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(pidl as *const core::ffi::c_void)) };
        }

        unsafe { CoUninitialize() };
    }
}

//! CalDAV 请求：走 Rust 侧的 reqwest，而不是前端的 `plugin-http`。
//!
//! 原因很具体：`plugin-http` 会强行给每个请求加 `Origin` 头（webview 的 origin），
//! 而 Feishu 的 CalDAV 网关见到 `Origin` 就直接回 403——同样的请求去掉这个头是 207。
//! 前端又没法自己删掉它（`Origin` 是 fetch 的 forbidden header，`new Request()`
//! 会静默丢弃），所以只有绕开插件这一条路。

use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;

#[derive(Serialize)]
pub struct DavResponse {
    pub status: u16,
    pub body: String,
    pub url: String,
}

/// 发一次 WebDAV 请求（PROPFIND / REPORT / OPTIONS）。
///
/// 只做三件事：带认证头、带 Depth、读回状态码与正文。307/308 由 reqwest 跟随，
/// 最终 URL 一并回给前端——相对 href 要按它解析。
#[tauri::command]
pub async fn caldav_request(
    url: String,
    method: String,
    authorization: String,
    depth: Option<String>,
    body: Option<String>,
) -> Result<DavResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|err| format!("client: {err}"))?;

    let verb = reqwest::Method::from_bytes(method.as_bytes())
        .map_err(|err| format!("method: {err}"))?;

    let mut request = client
        .request(verb, &url)
        .header(reqwest::header::AUTHORIZATION, authorization);
    if let Some(depth) = depth {
        request = request.header("Depth", depth);
    }
    if let Some(body) = body {
        request = request
            .header(reqwest::header::CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(body);
    }

    let response = request.send().await.map_err(|err| {
        if err.is_timeout() {
            "timeout".to_string()
        } else {
            format!("network: {err}")
        }
    })?;

    let status = response.status().as_u16();
    let final_url = response.url().to_string();
    let text = response.text().await.unwrap_or_default();

    Ok(DavResponse {
        status,
        body: text,
        url: final_url,
    })
}

/// 用 Windows DPAPI 加密一段密钥（这里只有 CalDAV 密码）。
///
/// 为什么是 DPAPI 而不是自造加密：密钥材料由 Windows 按「当前用户」保管
/// （用户在 DPAPI 里的主密钥文件受登录密码保护），密文拷到别的账户/机器就解不开。
/// 这样 `ics-subs.json` 里不再出现明文密码，也不必自己管一把对称密钥
/// （自管的密钥最后还是要明文落在某个文件里，等于没加密）。
///
/// 返回 base64（标准表）密文，空输入返回空串（前端用它表示「没有凭据」）。
#[tauri::command]
pub fn dpapi_protect(secret: String) -> Result<String, String> {
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

    if secret.is_empty() {
        return Ok(String::new());
    }

    let bytes = secret.as_bytes();
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptProtectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|err| format!("dpapi: {err}"))?;
    }

    let blob = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let encoded = base64::engine::general_purpose::STANDARD.encode(blob);
    free_blob(output);

    Ok(encoded)
}

/// 解开 [`dpapi_protect`] 生成的密文。只能在同一台机器的同一 Windows 用户下成功。
#[tauri::command]
pub fn dpapi_unprotect(token: String) -> Result<String, String> {
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
    };

    if token.is_empty() {
        return Ok(String::new());
    }

    let encoded = base64::engine::general_purpose::STANDARD
        .decode(token.as_bytes())
        .map_err(|err| format!("base64: {err}"))?;
    if encoded.is_empty() {
        return Ok(String::new());
    }

    let input = CRYPT_INTEGER_BLOB {
        cbData: encoded.len() as u32,
        pbData: encoded.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptUnprotectData(
            &input,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
        .map_err(|err| format!("dpapi: {err}"))?;
    }

    let blob = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
    let secret = String::from_utf8(blob.to_vec()).map_err(|err| format!("utf8: {err}"))?;
    free_blob(output);

    Ok(secret)
}

/// DPAPI 用 `LocalAlloc` 分配输出缓冲，必须 `LocalFree`，否则每次解密漏一份明文。
fn free_blob(blob: windows::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB) {
    if blob.pbData.is_null() {
        return;
    }
    unsafe {
        let _ = windows::Win32::Foundation::LocalFree(windows::Win32::Foundation::HLOCAL(
            blob.pbData as *mut core::ffi::c_void,
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::{dpapi_protect, dpapi_unprotect};

    #[test]
    fn dpapi_roundtrip() {
        let secret = "wLne2DPuR9-密码-roundtrip!";
        let token = dpapi_protect(secret.to_string()).expect("protect");
        assert!(!token.is_empty(), "token should not be empty");
        assert!(!token.contains(secret), "token must not leak plaintext");

        // 密文是二进制、base64 编码，和解码后的明文必然不同
        let decoded = dpapi_unprotect(token.clone()).expect("unprotect");
        assert_eq!(decoded, secret);
    }

    #[test]
    fn dpapi_empty_stays_empty() {
        assert_eq!(dpapi_protect(String::new()).unwrap(), "");
        assert_eq!(dpapi_unprotect(String::new()).unwrap(), "");
    }

    #[test]
    fn dpapi_rejects_garbage() {
        assert!(dpapi_unprotect("not-a-ciphertext".to_string()).is_err());
    }
}

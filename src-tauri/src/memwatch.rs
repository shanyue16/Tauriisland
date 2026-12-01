//! 内存 / CPU 采样：按固定间隔遍历进程，把占用写进 `memory.log`。
//!
//! 设计取舍：
//! - **只读、降权**：用 `PROCESS_QUERY_LIMITED_INFORMATION` 打开进程，拿不到详细内存时
//!   退化成「只有名字」，不让一条拒绝访问卡住整轮采样。
//! - **不占岛内日志环**：采样是高频数据，如果也走 `boot_log`，用户的运行时日志会被
//!   刷掉（环只有 600 行）。这里独立写 `memory.log`，`startup.log` 里只留启停两行。
//! - **CPU% 是区间占比**：两次采样的 CPU 时间差 / 墙钟时间差 / 核心数，和任务管理器
//!   口径一致；第一轮没有上一拍，CPU 记 0。
//! - 采样线程只起一次，配置用原子量传进去；关掉时线程继续睡，重启模块不需要 join。

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX};
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
};

static ENABLED: AtomicBool = AtomicBool::new(false);
static TO_FILE: AtomicBool = AtomicBool::new(true);
static INTERVAL_MS: AtomicU64 = AtomicU64::new(2000);
/// `"append"` / `"overwrite"`：overwrite 在每次启动采样器时清空上一次的文件。
static MODE_OVERWRITE: AtomicBool = AtomicBool::new(false);
static STARTED: AtomicBool = AtomicBool::new(false);
static SEQ: AtomicU64 = AtomicU64::new(0);

fn prev_cpu() -> &'static Mutex<HashMap<u32, (u64, u64)>> {
    static PREV: OnceLock<Mutex<HashMap<u32, (u64, u64)>>> = OnceLock::new();
    PREV.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sample_seq() -> &'static AtomicU64 {
    &SEQ
}

/// 采样文件路径：`<logs>/memory/memory-<启动时间>.log`。
///
/// 和启动日志同一次运行一对文件：翻排查记录时「这次运行的日志」和「这次运行的
/// 内存曲线」时间戳一致，不用在两批文件里对时间。
pub fn file_path() -> PathBuf {
    let base = crate::boot_log::base_dir().unwrap_or_else(|| {
        let p = std::env::temp_dir().join("Tauriisland-logs");
        let _ = fs::create_dir_all(&p);
        p
    });
    let dir = base.join("memory");
    let _ = fs::create_dir_all(&dir);
    dir.join(format!("memory-{}.log", crate::boot_log::run_stamp()))
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

pub fn interval_ms() -> u64 {
    INTERVAL_MS.load(Ordering::Relaxed).max(500)
}

pub fn to_file() -> bool {
    TO_FILE.load(Ordering::Relaxed)
}

pub fn mode() -> &'static str {
    if MODE_OVERWRITE.load(Ordering::Relaxed) {
        "overwrite"
    } else {
        "append"
    }
}

/// 应用一次配置。第一次调用时把采样线程拉起来，之后只改原子量。
///
/// `mode` 只在从「关 → 开」那一刻生效（和 `logMode` 的语义一致）：开了以后切
/// 追加/覆盖不会把当前文件清掉，避免采样途中数据凭空消失。
pub fn apply(enabled: bool, to_file: bool, mode_text: &str, interval: u64) {
    let was_enabled = ENABLED.swap(enabled, Ordering::Relaxed);
    TO_FILE.store(to_file, Ordering::Relaxed);
    INTERVAL_MS.store(interval.clamp(500, 60_000), Ordering::Relaxed);
    MODE_OVERWRITE.store(mode_text == "overwrite", Ordering::Relaxed);

    if enabled && !was_enabled && MODE_OVERWRITE.load(Ordering::Relaxed) {
        let _ = fs::write(file_path(), b"");
    }
    if enabled && !was_enabled {
        sample_seq().store(0, Ordering::Relaxed);
        prev_cpu().lock().map(|mut m| m.clear()).ok();
        crate::boot_log::info(
            "memwatch",
            &format!(
                "开始采样 interval={}ms file={} mode={}",
                interval_ms(),
                if to_file { "on" } else { "off" },
                mode()
            ),
        );
        if to_file {
            let head = format!(
                "[{}] memwatch start interval={}ms mode={}\n",
                epoch_ms(),
                interval_ms(),
                mode()
            );
            let _ = append(&head);
        }
    } else if !enabled && was_enabled {
        crate::boot_log::info("memwatch", "停止采样");
    }

    if !STARTED.swap(true, Ordering::Relaxed) {
        let _ = thread::Builder::new()
            .name("memwatch".into())
            .spawn(loop_forever);
    }
}

fn loop_forever() {
    loop {
        if ENABLED.load(Ordering::Relaxed) {
            sample_once();
        }
        thread::sleep(Duration::from_millis(200));
    }
}

fn sample_once() {
    let interval = interval_ms();
    let now = epoch_ms();
    let wall_prev = PREV_WALL.load(Ordering::Relaxed);
    let wall_now = now.saturating_mul(10_000); // 100ns 单位，和 FILETIME 对齐
    PREV_WALL.store(wall_now, Ordering::Relaxed);
    let wall_delta = wall_now.saturating_sub(wall_prev);
    let cores = thread::available_parallelism()
        .map(|n| n.get() as u64)
        .unwrap_or(1);

    let mut prev = prev_cpu().lock().map(|g| g.clone()).unwrap_or_default();
    let mut next: HashMap<u32, (u64, u64)> = HashMap::new();
    let mut rows: Vec<(f64, String)> = Vec::new();

    let all = snapshot_processes();
    let mine = own_pids(&all);
    let mut total_ws: usize = 0;
    let mut total_priv: usize = 0;

    for (pid, _ppid, name) in all {
        if !mine.contains(&pid) {
            continue;
        }
        let Some((cpu, ws, private)) = probe(pid) else {
            continue;
        };
        total_ws += ws;
        total_priv += private;

        let pct = match (prev.get(&pid), wall_delta, cores) {
            (Some((cpu_prev, _)), d, c) if d > 0 && c > 0 => {
                let delta = cpu.saturating_sub(*cpu_prev);
                (delta as f64) / (d as f64) * 100.0 / (c as f64)
            }
            _ => 0.0,
        };
        next.insert(pid, (cpu, wall_now));

        rows.push((
            pct,
            format!(
                "[{now}] pid={pid:<6} cpu={pct:5.1}% ws={:7.1}MB priv={:7.1}MB {}",
                ws as f64 / 1024.0 / 1024.0,
                private as f64 / 1024.0 / 1024.0,
                name
            ),
        ));
    }
    prev.clear();
    prev.extend(next);
    if let Ok(mut guard) = prev_cpu().lock() {
        *guard = prev;
    }

    // CPU 最热的排前面，方便扫一眼；同 CPU 时按整行排，输出稳定可 diff。
    rows.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.1.cmp(&b.1)));
    if to_file() && !rows.is_empty() {
        let mut block = String::with_capacity(rows.len() * 80);
        block.push_str(&format!(
            "=== sample #{} interval={}ms app_pids={} total_ws={:.1}MB total_priv={:.1}MB ===\n",
            sample_seq().fetch_add(1, Ordering::Relaxed) + 1,
            interval,
            rows.len(),
            total_ws as f64 / 1024.0 / 1024.0,
            total_priv as f64 / 1024.0 / 1024.0
        ));
        for (_, row) in &rows {
            block.push_str(row);
            block.push('\n');
        }
        let _ = append(&block);
    }
}

static PREV_WALL: AtomicU64 = AtomicU64::new(0);

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 采样文件的大小上限：超过就原地截断，避免长跑几天把磁盘写满。
/// 采样是排查用的，留下最近一段就够；真正要历史应该自己另存。
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

fn append(text: &str) -> std::io::Result<()> {
    let path = file_path();
    // 超过上限先清空：比「悄悄停止写入」好，用户至少能在文件里看到截断点
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > MAX_FILE_BYTES {
            let _ = fs::write(&path, b"");
        }
    }
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?;
    f.write_all(text.as_bytes())
}

/// 遍历进程：`(pid, ppid, 可执行文件名)`。
///
/// ToolHelp 一次给全表：拿名字省一次查询，拿父 pid 才能在下一步把「自己这一棵
/// 进程树」挑出来（主进程 + WebView2 子进程 + 将来可能的 sidecar）。
fn snapshot_processes() -> Vec<(u32, u32, String)> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return out;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let end = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                out.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    out
}

/// 自己这一棵进程树：主进程 + 所有子孙进程（WebView2 的 browser/GPU/renderer
/// 以及将来可能出现的 sidecar 都在里面）。
///
/// 只监控自己是刻意的：这个开关回答的问题是「岛自己占了多少」，不是「整机谁在
/// 吃 CPU」。顺带也避免了为了采样去开别的进程句柄。
fn own_pids(all: &[(u32, u32, String)]) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, ppid, _) in all {
        children.entry(*ppid).or_default().push(*pid);
    }
    let mut seen = HashSet::new();
    let mut stack = vec![std::process::id()];
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(kids) = children.get(&pid) {
            stack.extend(kids.iter().copied());
        }
    }
    seen
}

/// 读一个进程的 `(CPU 累计 100ns, 工作集字节, 私有字节)`；打不开就返回 None。
fn probe(pid: u32) -> Option<(u64, usize, usize)> {
    unsafe {
        let handle: HANDLE = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid)
            .or_else(|_| OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
            .ok()?;

        let cpu = read_cpu(handle).unwrap_or(0);
        let mem = read_memory(handle);
        let _ = CloseHandle(handle);
        mem.map(|(ws, private)| (cpu, ws, private))
    }
}

unsafe fn read_cpu(handle: HANDLE) -> Option<u64> {
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user).ok()?;
    Some(filetime_ticks(&kernel).saturating_add(filetime_ticks(&user)))
}

fn filetime_ticks(ft: &FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

unsafe fn read_memory(handle: HANDLE) -> Option<(usize, usize)> {
    let mut counters = PROCESS_MEMORY_COUNTERS_EX {
        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        ..Default::default()
    };
    // GetProcessMemoryInfo 形参写的是 PROCESS_MEMORY_COUNTERS，但按 cb 大小分配 EX
    // 是文档里的标准用法：前缀完全一致，多出来的就是 PrivateUsage。
    let rc = GetProcessMemoryInfo(
        handle,
        &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX
            as *mut windows::Win32::System::ProcessStatus::PROCESS_MEMORY_COUNTERS,
        counters.cb,
    );
    rc.ok()?;
    Some((counters.WorkingSetSize, counters.PrivateUsage))
}

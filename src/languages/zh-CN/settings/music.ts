/** 设置：歌曲（播放器白名单 / 歌词源）（zh-CN）。key 前缀 settings.music */
import type { Dict } from "../../types";

export const music: Dict = {
  "settings.music.title": "歌曲设置 - 白名单",
  "settings.music.whitelist": "播放器白名单",
  "settings.music.whitelistHint":
    "只有白名单内的播放器才会触发歌曲信息获取（忽略大小写、包含匹配）",
  "settings.music.whitelistEmpty": "白名单为空：当前不过滤，任何播放器都会读取",
  "settings.music.addTitle": "添加播放器",
  "settings.music.addHint": "手动输入播放器进程名（如 Spotify.exe），或自动从当前 SMTC 会话中检测",
  "settings.music.inputPlaceholder": "输入播放器进程名（如 Spotify.exe）",
  "settings.music.emptyInput": "请输入播放器进程名",
  "settings.music.alreadyInWhitelist": "{name} 已在白名单中",
  "settings.music.added": "已添加 {name}",
  "settings.music.removed": "已移除 {name}",
  "settings.music.detectTitle": "获取播放进程",
  "settings.music.detectHint": "从当前系统媒体会话读取正在播放的播放器标识，并加入白名单",
  "settings.music.detect": "获取播放进程",
  "settings.music.detectNone": "未检测到正在播放的播放器",
  "settings.music.detectAlready": "当前播放器「{name}」已在白名单中",
  "settings.music.detectFail": "读取播放进程失败",
  "settings.music.localLyric": "本地歌词接口",
  "settings.music.localLyricHint":
    "本机的三方程序获取歌词（默认 Folia 的 32109 接口）",
  "settings.music.endpoint": "接口地址",
  "settings.music.timeout": "请求超时（ms）",
  "settings.music.wordByWord": "逐字高亮",
  "settings.music.wordByWordHint": "关掉则只按行高亮（数据仍会取，只是不用逐字时间轴）",
  "settings.music.trustLocal": "完全信任本地歌词",
  "settings.music.trustLocalHint":
    "接口只要返回歌词就直接用，不核对曲目，里面放的一定是你在听的那首。关闭时仍然核对，但歌词文件里没有可解析的曲目信息时会直接采用",
  "settings.music.probe": "检测接口",
  "settings.music.probeFail": "检测失败",
  "settings.music.recent": "最近一次：{outcome}",
  "settings.music.wantPlaying": "岛上在放：{track}",
  "settings.music.gotPlaying": "接口在放：{track}",
  "settings.music.gotNone": "（读不到）",
  "settings.music.mismatchHint":
    "两个曲名不一样，所以整份被丢弃了（宁可不显示，也不显示别人的歌词）。两边时长接近＝多半是同一首歌的不同叫法；差得多＝播放器和 Folia 放的不是同一首",
  "settings.music.detail": "说明：{detail}",
  "settings.music.notFetched": "还没有取过数（换一首歌，或点上面的「检测接口」）",
  "settings.music.nowPlaying": "Now Playing",
  "settings.music.nowPlayingHint":
    "本机第三方程序 Now Playing 的接口。它同时给歌词（含逐字与翻译）与播放进度",
  "settings.music.nowPlayingNote":
    "注意：它的进度是按播放时钟推算的，只跟播放/暂停，不跟拖动进度条（网易云与全民K歌除外）。所以在别的播放器上拖了进度条，这里的进度会一直偏着，直到暂停/切歌才可能重新对上",
  "settings.music.npMismatch": "它报的是另一首歌，所以整份被丢弃了（宁可不显示，也不显示别人的歌词）",
  "settings.music.npNoSong": "服务在跑、但当前没有在放的东西 —— 检查 Now Playing 里选的平台对不对",
  "settings.music.npNotFetched": "还没有取过数（换一首歌，或确认 Now Playing 已启动、并已选对平台）",
  "settings.music.stage": "Stage API",
  "settings.music.stageHint":
    "从 Stage 客户端获取播放进度与歌词",
  "settings.music.token": "Token",
  "settings.music.tokenPlaceholder": "在 Stage 客户端里复制",
  "settings.music.stageRecent": "最近一次：{outcome}",
  "settings.music.stagePlaying": "Stage 在放：{track}",
  "settings.music.stageProgress": "进度：{position}",
  "settings.music.stageMismatch": "两边的曲目对不上，所以没有采用这个进度（播放器和 Folia 放的不是同一首）",
  "settings.music.stageNotFetched": "还没有取过数（开启并填好 token，播一首歌看看）",
};

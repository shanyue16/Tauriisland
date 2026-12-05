import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSettings } from "../../stores/settings";
import { useI18n } from "../../languages";
import {
  onAmllLyricInfo,
  requestAmllLyricInfo,
  type AmllLyricInfo,
} from "../../services/lyricSourceInfo";

/**
 * 实验性页
 *
 * 只放「默认关闭、可能随时改动」的选项：
 * - 逐字歌词渲染（原先挂在歌曲页的本地歌词接口下）；
 * - AMLL TTML DB 歌词源（数据在 GitHub 上，国内直连常不通）。
 *   开启后在这里显示**当前这首歌**命中的那一份歌词：文件名链接 + 作者。
 */

/** 用系统浏览器打开链接（走 `open_url`，Rust 侧有白名单，只放行本项目与 AMLL 地址）。 */
function openUrl(url: string) {
  void invoke("open_url", { url }).catch((e) => {
    console.warn("[settings] open_url failed:", e);
  });
}

export default function ExperimentalSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();

  // 当前命中的 AMLL 歌词（另一个窗口取歌词、经 islands://sync 广播过来）
  const [amllInfo, setAmllInfo] = useState<AmllLyricInfo | null>(null);
  // 是否已经收到过一次广播 —— 区分「还没播过歌」和「这首歌没命中」
  const [amllSeen, setAmllSeen] = useState(false);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void onAmllLyricInfo((info) => {
      if (!alive) return;
      setAmllInfo(info);
      setAmllSeen(true);
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
      // 订阅好了再问：命中广播可能早在本页打开之前就发过了
      void requestAmllLyricInfo().catch(() => {});
    }).catch(() => {
      // 非 Tauri 环境（浏览器里跑 Vite 预览）没有事件总线：静默降级
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  const amllAuthor = amllInfo?.author || amllInfo?.authorId || null;
  const songLabel = amllInfo
    ? [amllInfo.title, amllInfo.artist].filter(Boolean).join(" — ")
    : "";

  return (
    <div className="space-y-5">
      {/* 页名由设置窗口的固定标题栏给出 */}
      <div className="text-[11px] opacity-55 leading-relaxed">
        {t("settings.experimental.hint")}
      </div>

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[12px]">{t("settings.music.wordByWord")}</div>
          <div className="text-[11px] opacity-55 leading-relaxed mt-0.5">
            {t("settings.music.wordByWordHint")}
          </div>
        </div>
        <div
          className={`switch shrink-0${settings.wordByWordEnabled ? " active" : ""}`}
          onClick={() => updateSettings({ wordByWordEnabled: !settings.wordByWordEnabled })}
        />
      </div>

      <div>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[12px]">{t("settings.music.amllTtml")}</div>
            <div className="text-[11px] opacity-55 leading-relaxed mt-0.5">
              {t("settings.music.amllTtmlHint")}
            </div>
          </div>
          <div
            className={`switch shrink-0${settings.amllTtmlEnabled ? " active" : ""}`}
            onClick={() => updateSettings({ amllTtmlEnabled: !settings.amllTtmlEnabled })}
          />
        </div>

        {/* 当前歌词的出处：只在开启时出现 */}
        {settings.amllTtmlEnabled && (
          <div
            className="mt-2 rounded-lg px-3 py-2 text-[11px] leading-relaxed"
            style={{ background: "var(--surface-1)" }}
          >
            {amllInfo ? (
              <div className="space-y-0.5">
                <div className="opacity-80">
                  {t("settings.music.amllTtmlCurrent", { song: songLabel })}
                </div>
                <div className="opacity-60">
                  {amllAuthor ? (
                    <>
                      {t("settings.music.amllTtmlAuthor")}
                      {amllInfo.author && amllInfo.authorUrl ? (
                        <button
                          className="underline underline-offset-2 hover:opacity-80"
                          onClick={() => openUrl(amllInfo.authorUrl as string)}
                        >
                          {amllInfo.author}
                        </button>
                      ) : (
                        <span>{amllAuthor}</span>
                      )}
                    </>
                  ) : (
                    <span>{t("settings.music.amllTtmlAuthorUnknown")}</span>
                  )}
                  {amllInfo.mirror ? ` · ${t("settings.music.amllTtmlMirror", { mirror: amllInfo.mirror })}` : ""}
                </div>
                <button
                  className="underline underline-offset-2 hover:opacity-80 opacity-60 text-left break-all"
                  title={t("settings.music.amllTtmlOpenFile")}
                  onClick={() => openUrl(amllInfo.fileUrl)}
                >
                  {amllInfo.file}
                </button>
              </div>
            ) : (
              <div className="opacity-55">
                {amllSeen
                  ? t("settings.music.amllTtmlNoMatch")
                  : t("settings.music.amllTtmlWaiting")}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

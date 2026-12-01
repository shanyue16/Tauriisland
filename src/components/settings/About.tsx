import { invoke } from "@tauri-apps/api/core";
import logo from "../../assets/logo.png";
import { APP_STACK_LINE, APP_VERSION } from "../../config/appInfo";
import { useI18n } from "../../i18n";

const REPO_URL = "https://github.com/shanyue16/Tauriisland";
const ISSUES_URL = "https://github.com/shanyue16/Tauriisland/issues";

/** GitHub 官方 mark（Simple Icons 同款路径，viewBox 16×16）。 */
function GitHubMark({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

export default function About() {
  const { t } = useI18n();

  const open = (url: string) => {
    void invoke("open_url", { url }).catch(() => {
      /* 打不开链接不该弹错误，用户能看见地址也就够了 */
    });
  };

  const linkClass =
    "flex items-center gap-2 px-3 py-2 rounded-lg text-[11px] transition-colors hover:bg-[var(--surface-2)]";

  return (
    <div className="space-y-4">
      <h3 className="text-[13px] font-semibold opacity-90">{t("settings.about.title")}</h3>

      <div className="flex flex-col items-center py-4">
        <div
          className="w-20 h-14 rounded-2xl flex items-center justify-center mb-3 overflow-hidden"
          style={{ background: "var(--surface-2)" }}
        >
          {/* 品牌标志是横长的胶囊（约 2.2:1），放进扁一点的方框里按宽度铺满即可 */}
          <img src={logo} alt="Tauriisland" className="w-[68px] h-14 object-contain" />
        </div>
        <div className="text-[14px] font-semibold">Tauriisland</div>
        <div className="text-[11px] opacity-50 mt-1">{t("settings.about.subtitle")}</div>
        <div className="text-[10px] opacity-40 mt-1">
          {t("settings.about.version", { version: APP_VERSION })}
        </div>
      </div>

      <div className="rounded-lg overflow-hidden" style={{ background: "var(--surface-1)" }}>
        <button
          type="button"
          className={`${linkClass} w-full text-left`}
          onClick={() => open(REPO_URL)}
        >
          <GitHubMark />
          <span className="flex-1">{t("settings.about.repository")}</span>
          <span className="text-[10px] opacity-40 select-text">shanyue16/Tauriisland</span>
        </button>
        <div style={{ height: 1, background: "var(--border, rgba(0,0,0,0.08))" }} />
        <button
          type="button"
          className={`${linkClass} w-full text-left`}
          onClick={() => open(ISSUES_URL)}
        >
          <GitHubMark />
          <span className="flex-1">{t("settings.about.reportIssue")}</span>
          <span className="text-[10px] opacity-40">↗</span>
        </button>
      </div>

      <div className="text-[10px] opacity-40 text-center">
        {t("settings.about.stack", { stack: APP_STACK_LINE })}
      </div>

      <div className="text-[10px] opacity-40 text-center">{t("settings.about.license")}</div>
    </div>
  );
}

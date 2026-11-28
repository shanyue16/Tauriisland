import logo from "../../assets/logo.png";
import { APP_STACK_LINE, APP_VERSION } from "../../config/appInfo";
import { useI18n } from "../../i18n";

export default function About() {
  const { t } = useI18n();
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
        <div className="text-[10px] opacity-40 mt-1">{t("settings.about.version", { version: APP_VERSION })}</div>
      </div>

      <div
        className="rounded-lg p-3 text-[11px] opacity-60 leading-relaxed"
        style={{ background: "var(--surface-1)" }}
      >
        {t("settings.about.description")}
      </div>

      <div className="text-[10px] opacity-40 text-center">
        {t("settings.about.stack", { stack: APP_STACK_LINE })}
      </div>

      <div className="text-[10px] opacity-40 text-center">
        {t("settings.about.license")}
      </div>
    </div>
  );
}

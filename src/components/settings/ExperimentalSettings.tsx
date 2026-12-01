import { useSettings } from "../../stores/settings";
import { useI18n } from "../../i18n";

/**
 * 实验性页
 *
 * 只放「默认关闭、可能随时改动」的选项。目前是逐字歌词渲染
 * （原先挂在歌曲页的本地歌词接口下）。
 */
export default function ExperimentalSettings() {
  const { settings, updateSettings } = useSettings();
  const { t } = useI18n();

  return (
    <div className="space-y-5">
      <h3 className="text-[13px] font-semibold opacity-90">{t("settings.experimental.title")}</h3>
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
    </div>
  );
}

import { useI18n } from "../../i18n";
import { MusicInterfacesSettings } from "./WhitelistSettings";

/**
 * 外部链接页
 *
 * 把原先散落在「歌曲」「通知」里的外部接口集中到一处：歌词接口、Now Playing、
 * Stage API（来自 WhitelistSettings）以及 HTTP 回环桥（见 BridgeSection）。
 */
export default function ExternalLinksSettings() {
  const { t } = useI18n();

  return (
    <div className="space-y-5">
      {/* 页名由设置窗口的固定标题栏给出 */}
      <div className="text-[11px] opacity-55 leading-relaxed">
        {t("settings.external.hint")}
      </div>

      <MusicInterfacesSettings />
    </div>
  );
}

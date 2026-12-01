import { useI18n } from "../../languages";
import { MusicInterfacesSettings } from "./WhitelistSettings";
import HttpBridgeCard from "./HttpBridgeCard";

/**
 * 外部链接页
 *
 * 把原先散落在「歌曲」「通知」里的外部接口集中到一处：HTTP 回环桥（HttpBridgeCard）、
 * 歌词接口、Now Playing、Stage API（来自 WhitelistSettings）。
 */
export default function ExternalLinksSettings() {
  const { t } = useI18n();

  return (
    <div className="space-y-5">
      {/* 页名由设置窗口的固定标题栏给出 */}
      <div className="text-[11px] opacity-55 leading-relaxed">
        {t("settings.external.hint")}
      </div>

      <HttpBridgeCard />
      <MusicInterfacesSettings />
    </div>
  );
}

import type { ReactNode } from "react";

/**
 * 设置页里的一个分区。
 *
 * 顶部的横向选项栏就是按这些分区生成的（扫描 `[data-settings-section]`），
 * 所以「分区 = 一个 tab」只有一处定义：这里。分区标题既是 tab 的文案来源，
 * 也是滚动定位的锚点；没给 label 的分区不生成 tab（比如跟在主分区后面的零散开关）。
 */
export default function Section({
  label,
  card = false,
  children,
}: {
  label?: string;
  /** 用卡片底（`--surface-1` + 圆角）承载，而不是纯分组 */
  card?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      data-settings-section
      data-label={label ?? ""}
      className={card ? "rounded-lg p-4 space-y-3" : "space-y-2.5"}
      style={card ? { background: "var(--surface-1)" } : undefined}
    >
      {label ? (
        <div
          className={
            card
              ? "text-[12px] font-medium"
              : "text-[11px] font-medium tracking-wide opacity-55"
          }
        >
          {label}
        </div>
      ) : null}
      {children}
    </section>
  );
}

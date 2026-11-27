import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * 岛的最后一道兜底。
 *
 * React 19 在渲染期抛错、又没有 error boundary 时会**卸载整棵树** —— 对一个常驻悬浮窗
 * 来说，表现就是「灵动岛凭空消失」：窗口还在（透明空壳），用户既看不到原因也没法恢复，
 * 只能自己重载。这里接住错误，把岛换成一颗可点击重载的小胶囊，至少还能自救；
 * 开发期 `installFatalOverlay` 仍会把原始异常画在页面上，方便定位。
 */
export class IslandErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[island] render crashed:", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        onClick={() => window.location.reload()}
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "rgba(20,20,22,0.94)",
          color: "var(--island-text, #F5F5F4)",
          fontFamily: "Inter, system-ui, sans-serif",
          fontSize: 12,
          letterSpacing: 0.2,
          cursor: "pointer",
          userSelect: "none",
        }}
      >
        灵动岛出错，点一下重载
      </div>
    );
  }
}

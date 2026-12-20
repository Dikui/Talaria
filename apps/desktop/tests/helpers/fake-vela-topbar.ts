import { vi } from "vitest";
import {
  widgetActions,
  widgetAttachments,
  type WidgetContext,
} from "@talaria/vela/plugin";

export function mountFakeVelaTopbar(
  root: HTMLElement,
  chart: unknown,
  opts: {
    readonly symbol?: string;
    readonly timeframe?: string;
    readonly locale?: string;
  } = {},
): () => void {
  if (!root.className) {
    root.className = "vela-workspace";
  }
  const topbar = document.createElement("div");
  topbar.className = "vela-widget-topbar";
  const leftHost = document.createElement("span");
  leftHost.className = "vela-widget-actions-left";
  const rightHost = document.createElement("span");
  rightHost.className = "vela-widget-actions";
  topbar.append(leftHost, rightHost);
  root.prepend(topbar);

  const stripsHost = document.createElement("div");
  stripsHost.className = "vela-ws-strips";
  root.appendChild(stripsHost);

  const ctx: WidgetContext = {
    chart: chart as WidgetContext["chart"],
    symbol: opts.symbol ?? "BINANCE:BTC-USDT-PERP",
    timeframe: opts.timeframe ?? "60",
    priceStyle: "candles",
    setSymbol: vi.fn(),
    setTimeframe: vi.fn(),
    setPriceStyle: vi.fn(),
    openSymbolSearch: vi.fn(),
    togglePanel: vi.fn(),
    dockStrip: (el) => {
      stripsHost.appendChild(el);
      const undock = (() => el.remove()) as ReturnType<WidgetContext["dockStrip"]>;
      undock.cover = vi.fn();
      return undock;
    },
    dockEdge: () => () => {},
    host: root,
    i18n: {
      locale: opts.locale ?? "zh-CN",
      direction: "ltr",
      t: (m) => (typeof m === "string" ? m : m.defaultMessage),
      format: {} as WidgetContext["i18n"]["format"],
    } as WidgetContext["i18n"],
    toast: vi.fn(),
    addIndicator: vi.fn(),
    addNativeIndicator: vi.fn(),
    stateChanged: vi.fn(),
    topbar: { isVisible: () => true, setVisible: vi.fn() },
    panels: {
      list: () => [],
      openId: () => null,
      isMaximized: () => false,
      onDidChange: () => () => {},
    },
    sidebar: {
      enabled: true,
      setBadge: vi.fn(),
      refresh: vi.fn(),
      isVisible: () => true,
      setVisible: vi.fn(),
    },
    fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
  };

  for (const action of widgetActions("topbar", ctx)) {
    if (action.target !== "topbar") continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.actionId = action.id;
    btn.dataset.testid = `vela-topbar-action-${action.id}`;
    btn.textContent = typeof action.label === "string" ? action.label : action.label.defaultMessage;
    btn.addEventListener("click", () => action.run(ctx));
    (action.align === "left" ? leftHost : rightHost).appendChild(btn);
  }

  const disposers: Array<() => void> = [];
  for (const att of widgetAttachments()) {
    if (!att.id.startsWith("talaria.")) continue;
    disposers.push(att.mount(ctx));
  }

  return () => {
    for (const d of disposers) d();
    topbar.remove();
    stripsHost.remove();
  };
}

export function attachTopbarActionButtons(topbar: HTMLElement, ctx: WidgetContext): void {
  const leftHost = topbar.querySelector<HTMLElement>(".vela-widget-actions-left") ?? topbar;
  const rightHost = topbar.querySelector<HTMLElement>(".vela-widget-actions") ?? topbar;
  for (const action of widgetActions("topbar", ctx)) {
    if (action.target !== "topbar") continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.actionId = action.id;
    btn.dataset.testid = `vela-topbar-action-${action.id}`;
    btn.textContent = typeof action.label === "string" ? action.label : action.label.defaultMessage;
    btn.addEventListener("click", () => action.run(ctx));
    (action.align === "left" ? leftHost : rightHost).appendChild(btn);
  }
}

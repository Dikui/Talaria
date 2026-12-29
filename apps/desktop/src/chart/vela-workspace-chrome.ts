import type { IndicatorHandle, Vela } from "@talaria/vela";
import {
  msg,
  registerIcon,
  registerLegendAction,
  registerLocale,
  registerSidePanel,
  registerWidgetAction,
  registerWidgetAttachment,
  type DockedStrip,
  type LegendIndicatorInfo,
  type LocalePack,
  type NativeIndicatorInfo,
  type SidebarControl,
  type WidgetContext,
} from "@talaria/vela/plugin";
import { Dialog, Tooltip, ensureUIHost, svg16 } from "@talaria/vela/ui";
import {
  assertDecimalStr,
  type Instrument,
  type PluginOrigin,
  type SystemTradingMode,
} from "@talaria/types";
import type {
  IndicatorAlertPrefill,
  PluginConfigToggleUpdate,
} from "../renderer/context/WorkbenchContext.js";
import {
  isClassicPluginDescriptor,
  isPluginDescriptorEnabled,
  type PluginDescriptor,
  type PluginParamField,
} from "../renderer/lib/gateway-client.js";
import {
  PLUGIN_NAME_EN,
  PLUGIN_NAME_ZH,
  getWorkbenchMessages,
  localizePluginDisplayName,
  localizePluginParamLabel,
  localizePluginParamOption,
  type WorkbenchLocale,
} from "../renderer/lib/i18n.js";
import {
  MARKET_DATA_SUBPANE_KEYS,
  isMarketDataSubpaneAvailable,
  type MarketDataSubpaneKey,
} from "../renderer/lib/market-data-subpanes.js";
import {
  hasAlertableSeriesCapability,
  isExemptChartIndicatorNativeType,
  nativeTypeToCorePlugin,
  resolvePrimarySeriesKey,
  toClassicPluginId,
  velaInputsToCoreParams,
} from "./vela-core-projections.js";

export const TALARIA_SIDE_PANEL_IDS = {
  watchlist: "talaria.watchlist",
  drafts: "talaria.drafts",
  research: "talaria.research",
  microstructure: "talaria.microstructure",
  execution: "talaria.execution",
  collab: "talaria.panel.collab",
} as const;

export const TALARIA_ACTION_IDS = {
  indicators: "indicators",
  layers: "talaria.layers",
  replay: "talaria.replay",
  toggleWatch: "talaria.toggle-watch",
  downloads: "talaria.downloads",
  freezeSnapshot: "talaria.freeze-snapshot",
  more: "talaria.more",
  exportPngMobile: "talaria.export-png",
  manageAiMobile: "talaria.manage-ai-outputs",
  contextPriceAlertBody: "talaria.context.price-alert-body",
  contextPriceAlertAxis: "talaria.context.price-alert-axis",
  contextWakeAiBody: "talaria.context.wake-ai-body",
  legendCreateAlert: "talaria.legend.create-alert",
} as const;

export type TalariaTopbarMenuId = "layers" | "replay" | "wakeup-summary" | "more";

export const TALARIA_ATTACHMENT_IDS = {
  chrome: "talaria.workspace-chrome",
  indicatorsDialog: "talaria.indicators-dialog",
} as const;

export type TalariaIndicatorTabId = "market-data" | "technical" | "structure" | "signal";

export type AlertsDockSection = "all" | "alerts" | "triggers" | "snapshots" | "audit";

export interface TalariaChromePortals {
  readonly watchlist: HTMLElement | null;
  readonly drafts: HTMLElement | null;
  readonly research: HTMLElement | null;
  readonly microstructure: HTMLElement | null;
  readonly execution: HTMLElement | null;
  readonly collab: HTMLElement | null;
  readonly alertsDockBody: HTMLElement | null;
  readonly trajectorySlot?: HTMLElement | null;
  readonly wakeupSlot?: HTMLElement | null;
  readonly topbarMenuHost?: HTMLElement | null;
}

export interface TalariaAlertsDockState {
  readonly open: boolean;
  readonly section: AlertsDockSection;
  readonly highlighted: boolean;
  readonly unreadCount: number;
  readonly covered: boolean;
}

export interface TalariaChromeSnapshot {
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly instrumentId: string;
  readonly activeInstrument: Instrument | null;
  readonly systemMode: SystemTradingMode;
  readonly pendingDraftCount: number;
  readonly activeAlertCount: number;
  readonly triggerCount: number;
  readonly snapshotCount: number;
  readonly auditCount: number;
  readonly plugins: readonly PluginDescriptor[];
  readonly marketDataSubpanes: readonly MarketDataSubpaneKey[];
  readonly latestPrice: string | null;
  readonly inSnapshotReplay: boolean;
  readonly freezingSnapshot: boolean;
  readonly activeRoundCount?: number;
  readonly pendingWakeupCount?: number;
  readonly watchedInstrumentIds?: readonly string[];
  readonly isCurrentInstrumentWatched?: boolean;
  readonly activeSourceCount?: number;
  readonly totalSourceCount?: number;
  readonly inBarReplay?: boolean;
  readonly openTopbarMenu?: TalariaTopbarMenuId | null;
}

export interface TalariaQuickPriceAlertInput {
  readonly name: string;
  readonly kind: "price_cross_above" | "price_cross_below";
  readonly value: string;
}

export interface TalariaIntradayRangePreset {
  readonly id: "1H" | "4H" | "12H";
  readonly tf: "1" | "5";
  readonly bars: number;
  readonly spanMs: number;
}

export const TALARIA_INTRADAY_RANGE_PRESETS: readonly TalariaIntradayRangePreset[] = [
  { id: "1H", tf: "1", bars: 200, spanMs: 60 * 60_000 },
  { id: "4H", tf: "1", bars: 320, spanMs: 4 * 60 * 60_000 },
  { id: "12H", tf: "5", bars: 200, spanMs: 12 * 60 * 60_000 },
];

export interface TalariaMethodBundleNativeStudy {
  readonly type: string;
}

export interface TalariaMethodBundle {
  readonly id: string;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
  readonly nativeStudies: readonly TalariaMethodBundleNativeStudy[];
  readonly corePluginIds: readonly string[];
}

export const TALARIA_METHOD_BUNDLES: readonly TalariaMethodBundle[] = [
  {
    id: "pa-swing",
    titleZh: "裸 K / PA 波段",
    titleEn: "Price Action Swing (PA)",
    descriptionZh: "K 线重叠度 + ATR + 波段关键位 + BOS/CHoCH + 二次测试箱体 + 扫损回收",
    descriptionEn: "Bar Overlap + ATR + Swing Key Levels + BOS/CHoCH + Trading Range + Liquidity Sweep",
    nativeStudies: [
      { type: "bar-overlap-efficiency" },
      { type: "average-true-range" },
    ],
    corePluginIds: [
      "structure.swing-key-level",
      "structure.bos-choch",
      "structure.trading-range",
      "signal.liquidity-sweep",
    ],
  },
  {
    id: "nison-candlesticks",
    titleZh: "Nison 蜡烛图与新价图",
    titleEn: "Nison Candlesticks & New-Price",
    descriptionZh: "差异指数 + 三线突破 + Renko + Kagi + 长实体区间 + 蜡烛形态 + 酒田计数",
    descriptionEn: "Disparity Index + TLB + Renko + Kagi + Nison Zones + Candlestick Patterns + Record Sessions",
    nativeStudies: [{ type: "disparity-index" }],
    corePluginIds: [
      "indicator.three-line-break",
      "indicator.renko-state",
      "indicator.kagi-state",
      "structure.nison-zones",
      "signal.candlestick-patterns",
      "signal.record-sessions",
    ],
  },
  {
    id: "adaptive-level-commander",
    titleZh: "多周期状态自适应总控 (AI)",
    titleEn: "Adaptive Regime Commander (AI)",
    descriptionZh: "市场状态+BFTR 传感器 + 多周期关键位 (1D/4H/1H) + 气候加权切换与分段跟踪止盈",
    descriptionEn: "Market Regime & BFTR + Multi-TF Levels (1D/4H/1H) + Climate-Weighted Allocation & Trailing Exits",
    nativeStudies: [
      { type: "bar-overlap-efficiency" },
      { type: "choppiness-index" },
      { type: "average-true-range" },
      { type: "disparity-index" },
    ],
    corePluginIds: [
      "indicator.market-regime",
      "structure.swing-key-level",
      "structure.bos-choch",
      "structure.nison-zones",
      "structure.trading-range",
      "indicator.three-line-break",
      "indicator.renko-state",
      "indicator.kagi-state",
    ],
  },
];

export interface TalariaChromeCallbacks {
  readonly onOpenDownloads?: () => void;
  readonly onToggleWatchCurrent?: () => Promise<void> | void;
  readonly onFreezeSnapshot?: () => Promise<unknown>;
  readonly onTogglePlugin?: (
    pluginId: string,
    enabled: boolean,
    params: Record<string, unknown>,
  ) => Promise<void>;
  readonly onTogglePluginsBatch?: (
    updates: readonly PluginConfigToggleUpdate[],
  ) => Promise<void>;
  readonly onRemoveUserPlugin?: (pluginId: string) => Promise<void>;
  readonly onReloadPlugins?: () => Promise<void>;
  readonly onToggleMarketDataSubpane?: (key: MarketDataSubpaneKey) => void;
  readonly onCreatePriceAlert?: (input: TalariaQuickPriceAlertInput) => Promise<void>;
  readonly onCreateIndicatorAlert?: (prefill: IndicatorAlertPrefill) => void;
  readonly resolveCharts?: () => readonly Vela[];
  readonly onApplyIntradayRange?: (preset: TalariaIntradayRangePreset) => Promise<void> | void;
  readonly onPortalsChange?: (portals: TalariaChromePortals) => void;
  readonly onAlertsDockStateChange?: (state: TalariaAlertsDockState) => void;
  readonly onSelectWakeupBar?: (ts: number) => void;
  readonly onToggleTopbarMenu?: (menu: TalariaTopbarMenuId) => void;
  readonly onExportPng?: () => void;
  readonly onOpenManageAiDialog?: () => void;
  readonly onFullscreenChange?: (isFullscreen: boolean) => void;
}

interface DockStripElements {
  readonly rootEl: HTMLElement;
  readonly barEl: HTMLElement;
  readonly toggleBtn: HTMLButtonElement;
  readonly iconEl: HTMLElement;
  readonly chevronEl: HTMLElement;
  readonly titleEl: HTMLElement;
  readonly countsEl: HTMLElement;
  readonly highlightBadgeEl: HTMLElement;
  readonly sectionBarEl: HTMLElement;
  readonly coverBtn: HTMLButtonElement;
  readonly bodyEl: HTMLElement;
  readonly dockedStrip: DockedStrip;
  readonly mountedInBottombar: boolean;
  readonly bottombarSepEl: HTMLElement | null;
}

interface IndicatorsDialogController {
  readonly dialog: Dialog;
  activeTab: TalariaIndicatorTabId;
  activeOriginFilter: "ALL" | PluginOrigin;
  searchQuery: string;
  expandedPluginIds: Set<string>;
  paramDrafts: Map<string, Record<string, string>>;
  pendingPluginActions: Map<string, "enabling" | "disabling" | "applying">;
  pendingBundleId: string | null;
  nativeStudies: readonly NativeIndicatorInfo[];
  loadingNatives: boolean;
  lastCtx: WidgetContext | null;
  show(ctx: WidgetContext): void;
  refresh(): void;
  destroy(): void;
}

interface ChromeHostState {
  readonly host: HTMLElement;
  portals: TalariaChromePortals;
  snapshot: TalariaChromeSnapshot;
  callbacks: TalariaChromeCallbacks;
  sidebarCtl: SidebarControl | null;
  lastCtx: WidgetContext | null;
  dockStrip: DockStripElements | null;
  alertsDockOpen: boolean;
  alertsDockSection: AlertsDockSection;
  alertsDockHighlighted: boolean;
  alertsDockUnreadCount: number;
  alertsDockCovered: boolean;
  indicatorsDialog: IndicatorsDialogController | null;
  priceAlertDialog: Dialog | null;
  intradayRangeButtons: Map<string, HTMLButtonElement>;
  rangeTooltips: Map<string, { readonly btn: HTMLButtonElement; readonly tip: Tooltip }>;
  activeIntradayRangeId: string | null;
  trajectorySlot: HTMLElement | null;
  wakeupSlot: HTMLElement | null;
  topbarMenuHost: HTMLElement | null;
}

const DEFAULT_SNAPSHOT: TalariaChromeSnapshot = {
  locale: "zh-CN",
  theme: "dark",
  instrumentId: "",
  activeInstrument: null,
  systemMode: "ANALYSIS_ONLY",
  pendingDraftCount: 0,
  activeAlertCount: 0,
  triggerCount: 0,
  snapshotCount: 0,
  auditCount: 0,
  plugins: [],
  marketDataSubpanes: [],
  latestPrice: null,
  inSnapshotReplay: false,
  freezingSnapshot: false,
};

const EMPTY_PORTALS: TalariaChromePortals = {
  watchlist: null,
  drafts: null,
  research: null,
  microstructure: null,
  execution: null,
  collab: null,
  alertsDockBody: null,
  trajectorySlot: null,
  wakeupSlot: null,
  topbarMenuHost: null,
};

const hostStateMap = new WeakMap<HTMLElement, ChromeHostState>();
const activeHostStates = new Set<ChromeHostState>();

let chromeRegistered = false;
let iconsAndLocalesRegistered = false;

const MSG_PANEL_WATCHLIST = msg("talaria.panel.watchlist", "Watchlist");
const MSG_PANEL_DRAFTS = msg("talaria.panel.drafts", "AI Drafts");
const MSG_PANEL_RESEARCH = msg("talaria.panel.research", "Research");
const MSG_PANEL_MICROSTRUCTURE = msg("talaria.panel.microstructure", "Perp Derivatives");
const MSG_PANEL_EXECUTION = msg("talaria.panel.execution", "Execution & Account");
const MSG_PANEL_COLLAB = msg("talaria.panel.collab", "Collaboration");
const MSG_ACTION_INDICATORS = msg("talaria.action.indicators", "Indicators & Plugins");
const MSG_ACTION_LAYERS = msg("talaria.action.layers", "Layers");
const MSG_ACTION_REPLAY = msg("talaria.action.replay", "Replay");
const MSG_ACTION_TOGGLE_WATCH = msg("talaria.action.toggleWatch", "Watch");
const MSG_ACTION_DOWNLOADS = msg("talaria.action.downloads", "Data Downloads");
const MSG_ACTION_FREEZE_SNAPSHOT = msg("talaria.action.freezeSnapshot", "Freeze Evidence Snapshot");
const MSG_ACTION_MORE = msg("talaria.action.more", "More tools");
const MSG_ACTION_EXPORT_PNG = msg("talaria.action.exportPng", "Export PNG");
const MSG_ACTION_MANAGE_AI = msg("talaria.action.manageAi", "Manage AI Outputs…");
const MSG_ACTION_PRICE_ALERT = msg(
  "talaria.action.createPriceAlert",
  "Create Price Alert at Cursor",
);
const MSG_ACTION_WAKE_AI_BAR = msg(
  "talaria.action.wakeAiBar",
  "Wake AI from Here",
);
const MSG_ACTION_LEGEND_CREATE_ALERT = msg(
  "talaria.action.legendCreateAlert",
  "Create Indicator Alert",
);

const CORE_LOCALE_EXTRA_EN: Readonly<Record<string, string>> = {
  "talaria.drawing.create-structure-alert": "Create Structure Alert",
  "talaria.drawing.wake-ai": "Wake AI",
  "talaria.drawing.create-trade-plan": "Create Trade Plan Draft",
  "talaria.market.oi": "Open Interest (USDT)",
  "talaria.market.oi.short": "OI",
  "talaria.market.rates": "Basis & Funding (bps)",
  "talaria.market.rates.short": "Rates",
  "talaria.market.ratio": "Top Trader L/S Ratio",
  "talaria.market.ratio.short": "L/S",
  "talaria.market.cvd-usd": "Spot vs Perp CVD (USD)",
  "talaria.market.cvd-usd.short": "CVD",
  "talaria.core.snapshot-replay": "Snapshot Replay Context",
  "talaria.backtest.trades": "Execution & Backtest Markers",
  "talaria.core.agent-trajectory": "AI Trajectory Bands & Lines",
};

const CORE_LOCALE_EXTRA_ZH: Readonly<Record<string, string>> = {
  "talaria.drawing.create-structure-alert": "创建结构预警",
  "talaria.drawing.wake-ai": "唤醒 AI",
  "talaria.drawing.create-trade-plan": "生成交易计划草稿",
  "talaria.market.oi": "持仓量 (USDT)",
  "talaria.market.oi.short": "持仓量",
  "talaria.market.rates": "基差与资金费率 (bps)",
  "talaria.market.rates.short": "费率",
  "talaria.market.ratio": "大户多空比",
  "talaria.market.ratio.short": "多空比",
  "talaria.market.cvd-usd": "现货 vs 永续 CVD (USD)",
  "talaria.market.cvd-usd.short": "CVD",
  "talaria.core.snapshot-replay": "快照回放上下文",
  "talaria.backtest.trades": "执行与回测标记",
  "talaria.core.agent-trajectory": "AI 轨迹区间与连线",
};

function buildCorePluginLocaleMessages(
  source: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [pluginId, label] of Object.entries(source)) {
    if (pluginId.startsWith("market-data.")) continue;
    const key = `talaria.core.${pluginId}`;
    out[key] = label;
    out[`${key}.short`] = label;
  }
  return out;
}

const TALARIA_LOCALE_EN: LocalePack = {
  locale: "en",
  messages: {
    "talaria.panel.watchlist": "Watchlist",
    "talaria.panel.drafts": "AI Drafts",
    "talaria.panel.research": "Offline Research",
    "talaria.panel.microstructure": "Perp Derivatives",
    "talaria.panel.execution": "Execution & Account",
    "talaria.panel.collab": "Collaboration",
    "talaria.action.indicators": "Indicators & Plugins",
    "talaria.action.layers": "Layers",
    "talaria.action.replay": "Replay",
    "talaria.action.toggleWatch": "Watch",
    "talaria.action.downloads": "Data Downloads",
    "talaria.action.freezeSnapshot": "Freeze Evidence Snapshot",
    "talaria.action.more": "More tools",
    "talaria.action.exportPng": "Export PNG",
    "talaria.action.manageAi": "Manage AI Outputs…",
    "talaria.action.createPriceAlert": "Create Price Alert",
    "talaria.action.wakeAiBar": "Wake AI from Here",
    "talaria.action.legendCreateAlert": "Create Indicator Alert",
    "widget.topbar.alerts": "Chart Events",
    ...CORE_LOCALE_EXTRA_EN,
    ...buildCorePluginLocaleMessages(PLUGIN_NAME_EN),
  },
};

const TALARIA_LOCALE_ZH_HANS: LocalePack = {
  locale: "zh-Hans",
  messages: {
    "talaria.panel.watchlist": "观察清单",
    "talaria.panel.drafts": "AI 提议草稿箱",
    "talaria.panel.research": "离线历史研究",
    "talaria.panel.microstructure": "永续衍生品明细",
    "talaria.panel.execution": "交易执行与账本",
    "talaria.panel.collab": "协同",
    "talaria.action.indicators": "指标与插件",
    "talaria.action.layers": "图层",
    "talaria.action.replay": "回放",
    "talaria.action.toggleWatch": "关注",
    "talaria.action.downloads": "历史数据下载",
    "talaria.action.freezeSnapshot": "冻结证据快照",
    "talaria.action.more": "更多工具",
    "talaria.action.exportPng": "导出 PNG",
    "talaria.action.manageAi": "管理 AI 输出…",
    "talaria.action.createPriceAlert": "快捷创建价格预警",
    "talaria.action.wakeAiBar": "从这里唤醒 AI",
    "talaria.action.legendCreateAlert": "设为指标预警",
    "widget.topbar.alerts": "图内事件",
    ...CORE_LOCALE_EXTRA_ZH,
    ...buildCorePluginLocaleMessages(PLUGIN_NAME_ZH),
  },
};

function wrapSvg(body: string): string {
  return svg16(body);
}

const TALARIA_ALERTS_AUDIT_SVG = wrapSvg(
  '<circle cx="8" cy="8" r="1.4" fill="currentColor" stroke="none"/><path d="M5.2 10.8a4 4 0 0 1 0-5.6"/><path d="M10.8 5.2a4 4 0 0 1 0 5.6"/><path d="M3 13a7.1 7.1 0 0 1 0-10"/><path d="M13 3a7.1 7.1 0 0 1 0 10"/>',
);

function ensureIconsAndLocales(): void {
  if (iconsAndLocalesRegistered) return;
  registerIcon(
    "talaria-watchlist",
    wrapSvg('<path d="M2.5 4h11"/><path d="M2.5 8h7.5"/><path d="M2.5 12h6.5"/><path d="m12.5 8.5.9 1.8 2 .3-1.4 1.4.3 2-1.8-.9-1.8.9.3-2-1.4-1.4 2-.3z"/>'),
  );
  registerIcon(
    "talaria-watch-star",
    wrapSvg('<path d="m8 2.1 1.8 3.6 4 .6-2.9 2.8.7 4L8 11.2l-3.6 1.9.7-4-2.9-2.8 4-.6z"/>'),
  );
  registerIcon(
    "talaria-drafts",
    wrapSvg(
      '<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 2v3"/><circle cx="6" cy="9" r="0.8" fill="currentColor" stroke="none"/><circle cx="10" cy="9" r="0.8" fill="currentColor" stroke="none"/>',
    ),
  );
  registerIcon(
    "talaria-research",
    wrapSvg('<path d="M6 2h4"/><path d="M7 2v4l-3.5 6.2A1 1 0 0 0 4.4 13.7h7.2a1 1 0 0 0 .9-1.5L9 6V2"/>'),
  );
  registerIcon(
    "talaria-microstructure",
    wrapSvg('<path d="M2.5 5.5 8 2.5l5.5 3L8 8.5z"/><path d="m2.5 8.5 5.5 3 5.5-3"/><path d="m2.5 11.5 5.5 3 5.5-3"/>'),
  );
  registerIcon(
    "talaria-execution",
    wrapSvg('<path d="M3 13V7h3v6H3z"/><path d="M7 13V3h3v10H7z"/><path d="M11 13V9h3v4h-3z"/>'),
  );
  registerIcon(
    "talaria-collab",
    wrapSvg(
      '<path d="M8 1.8l1.6 4.1 4.1 1.6-4.1 1.6L8 13.2l-1.6-4.1L2.3 7.5l4.1-1.6z"/>',
    ),
  );
  registerIcon(
    "talaria-downloads",
    wrapSvg('<ellipse cx="8" cy="4" rx="4.5" ry="1.8"/><path d="M3.5 4v8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8V4"/><path d="M3.5 8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8"/>'),
  );
  registerIcon(
    "talaria-connect",
    wrapSvg('<path d="M6.2 9.8 4 12a2.2 2.2 0 0 1-3.1-3.1l2.2-2.2"/><path d="M9.8 6.2 12 4a2.2 2.2 0 0 1 3.1 3.1L12.9 9.3"/><path d="M5.5 10.5 10.5 5.5"/>'),
  );
  registerIcon(
    "talaria-layers",
    wrapSvg(
      '<path d="M8 2.2 2.2 5.4 8 8.6l5.8-3.2L8 2.2z"/><path d="m2.2 8.6 5.8 3.2 5.8-3.2"/><path d="m2.2 11.4 5.8 3.2 5.8-3.2"/>',
    ),
  );
  registerIcon(
    "talaria-replay",
    wrapSvg(
      '<path d="M3 8a5 5 0 1 1 1.5 3.6"/><path d="M3 4.5V8h3.5"/><path d="M8 5.2V8l2 1.2"/>',
    ),
  );
  registerIcon(
    "talaria-more",
    wrapSvg(
      '<circle cx="3.2" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none"/><circle cx="12.8" cy="8" r="1.2" fill="currentColor" stroke="none"/>',
    ),
  );
  registerIcon(
    "talaria-export-png",
    wrapSvg(
      '<path d="M8 2.2v7.6"/><path d="m5 6.8 3 3 3-3"/><path d="M2.5 11.2v1.6a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-1.6"/>',
    ),
  );
  registerIcon(
    "talaria-snapshot",
    wrapSvg(
      '<path d="M8 1.5 2.5 3.6v4.1c0 3.3 2.3 5.9 5.5 6.8 3.2-.9 5.5-3.5 5.5-6.8V3.6L8 1.5z"/><rect x="5" y="6.3" width="6" height="4" rx="0.9"/><circle cx="8" cy="8.3" r="1.1"/>',
    ),
  );
  registerIcon(
    "talaria-bell",
    wrapSvg('<path d="M8 2a3.5 3.5 0 0 0-3.5 3.5V8L3 10.5v.8h10v-.8L11.5 8V5.5A3.5 3.5 0 0 0 8 2z"/><path d="M6.6 12.8a1.4 1.4 0 0 0 2.8 0"/>'),
  );
  registerIcon("talaria-alerts-audit", TALARIA_ALERTS_AUDIT_SVG);
  registerLocale(TALARIA_LOCALE_EN);
  registerLocale(TALARIA_LOCALE_ZH_HANS);
  iconsAndLocalesRegistered = true;
}

function getOrCreateHostState(host: HTMLElement): ChromeHostState {
  let existing = hostStateMap.get(host);
  if (existing) return existing;
  existing = {
    host,
    portals: { ...EMPTY_PORTALS },
    snapshot: { ...DEFAULT_SNAPSHOT },
    callbacks: {},
    sidebarCtl: null,
    lastCtx: null,
    dockStrip: null,
    alertsDockOpen: false,
    alertsDockSection: "all",
    alertsDockHighlighted: false,
    alertsDockUnreadCount: 0,
    alertsDockCovered: false,
    indicatorsDialog: null,
    priceAlertDialog: null,
    intradayRangeButtons: new Map(),
    rangeTooltips: new Map(),
    activeIntradayRangeId: null,
    trajectorySlot: null,
    wakeupSlot: null,
    topbarMenuHost: null,
  };
  hostStateMap.set(host, existing);
  return existing;
}

const BOTTOMBAR_RANGE_TOOLTIPS: Readonly<Record<string, { readonly zh: string; readonly en: string }>> = {
  "1H": { zh: "近 1 小时（切换至 1m 周期）", en: "Last 1 hour (1m)" },
  "4H": { zh: "近 4 小时（切换至 1m 周期）", en: "Last 4 hours (1m)" },
  "12H": { zh: "近 12 小时（切换至 5m 周期）", en: "Last 12 hours (5m)" },
  "1D": { zh: "近 1 天（切换至 1m 周期）", en: "Last 1 day (1m)" },
  "7D": { zh: "近 7 天（切换至 5m 周期）", en: "Last 7 days (5m)" },
  "1M": { zh: "近 1 个月（切换至 30m 周期）", en: "Last 1 month (30m)" },
  "3M": { zh: "近 3 个月（切换至 1h 周期）", en: "Last 3 months (1h)" },
  "6M": { zh: "近 6 个月（切换至 4h 周期）", en: "Last 6 months (4h)" },
  YTD: { zh: "今年以来（切换至 1D 周期）", en: "Year to date (1D)" },
  "1Y": { zh: "近 1 年（切换至 1D 周期）", en: "Last 1 year (1D)" },
  "5Y": { zh: "近 5 年（切换至 1W 周期）", en: "Last 5 years (1W)" },
  ALL: { zh: "全部历史（切换至 1W 周期）", en: "All available history (1W)" },
};

export function getBottombarRangeTooltip(
  rangeId: string,
  locale: WorkbenchLocale,
): string | null {
  const entry = BOTTOMBAR_RANGE_TOOLTIPS[rangeId];
  if (!entry) return null;
  return locale === "zh-CN" ? entry.zh : entry.en;
}

function resolveBottombarRangeId(btn: HTMLButtonElement): string | null {
  const explicit = btn.dataset.talariaRangeId ?? btn.dataset.talariaRangeKey;
  if (explicit && BOTTOMBAR_RANGE_TOOLTIPS[explicit]) return explicit;
  const label = (btn.textContent ?? "").trim();
  if (label === "全部") return "ALL";
  if (label === "年初至今") return "YTD";
  const upper = label.toUpperCase();
  return BOTTOMBAR_RANGE_TOOLTIPS[upper] ? upper : null;
}

function syncBottombarRangeTooltips(state: ChromeHostState): void {
  for (const [rangeId, entry] of state.rangeTooltips) {
    const text = getBottombarRangeTooltip(rangeId, state.snapshot.locale);
    if (!text) continue;
    entry.tip.setContent(text);
    entry.btn.setAttribute("aria-label", text);
  }
}

export function getTalariaSidePanelTitle(panelId: string, locale: WorkbenchLocale): string {
  const isZh = locale === "zh-CN";
  switch (panelId) {
    case TALARIA_SIDE_PANEL_IDS.watchlist:
      return isZh ? "观察清单" : "Watchlist";
    case TALARIA_SIDE_PANEL_IDS.drafts:
      return isZh ? "AI 提议草稿箱" : "AI Drafts";
    case TALARIA_SIDE_PANEL_IDS.research:
      return isZh ? "离线历史研究" : "Offline Research";
    case TALARIA_SIDE_PANEL_IDS.microstructure:
      return isZh ? "永续衍生品明细" : "Perp Derivatives";
    case TALARIA_SIDE_PANEL_IDS.execution:
      return isZh ? "交易执行与账本" : "Execution & Account";
    case TALARIA_SIDE_PANEL_IDS.collab:
      return isZh ? "协同" : "Collaboration";
    default:
      return panelId;
  }
}

export const VELA_MARKET_DATA_NATIVE_TYPES: ReadonlySet<string> = new Set(["volume"]);

export const VELA_STRUCTURE_NATIVE_TYPES: ReadonlySet<string> = new Set([
  "pivot-points",
  "52-week-high-low",
  "zigzag",
  "williams-fractal",
  "po3",
]);

function isBuiltInChartStudy(info: Pick<NativeIndicatorInfo, "type">): boolean {
  return !info.type.startsWith("talaria.");
}

export function classifyNativeStudyTab(
  info: Pick<NativeIndicatorInfo, "type">,
): "market-data" | "technical" | "structure" {
  if (VELA_MARKET_DATA_NATIVE_TYPES.has(info.type)) {
    return "market-data";
  }
  if (VELA_STRUCTURE_NATIVE_TYPES.has(info.type)) {
    return "structure";
  }
  return "technical";
}

export function classifyTalariaPluginTab(
  plugin: PluginDescriptor,
): Exclude<TalariaIndicatorTabId, "market-data"> {
  const kind = plugin.manifest.kind;
  if (kind === "structure") return "structure";
  if (kind === "signal") return "signal";
  return "technical";
}

function getTabLabel(tabId: TalariaIndicatorTabId, locale: WorkbenchLocale): string {
  const isZh = locale === "zh-CN";
  switch (tabId) {
    case "market-data":
      return isZh ? "市场数据" : "Market Data";
    case "technical":
      return isZh ? "技术指标" : "Technical Indicators";
    case "structure":
      return isZh ? "市场结构" : "Market Structure";
    case "signal":
      return isZh ? "交易信号" : "Trading Signals";
  }
}

export const VIEWPORT_COUPLED_NATIVE_TYPES: ReadonlySet<string> = new Set(["vpvr", "po3"]);

export const MULTI_SYMBOL_NATIVE_TYPES: ReadonlySet<string> = new Set([
  "correlation-coefficient",
  "correlation-log",
]);

function getPhysicalExceptionLabel(
  nativeType: string,
  locale: WorkbenchLocale,
): { readonly kind: "viewport" | "multi-symbol"; readonly text: string; readonly tooltip: string } | null {
  const isZh = locale === "zh-CN";
  if (VIEWPORT_COUPLED_NATIVE_TYPES.has(nativeType)) {
    return {
      kind: "viewport",
      text: isZh ? "视口范围" : "Viewport",
      tooltip: isZh
        ? "随当前图表可见视口范围动态统计"
        : "Viewport-coupled study computed over the visible range",
    };
  }
  if (MULTI_SYMBOL_NATIVE_TYPES.has(nativeType)) {
    return {
      kind: "multi-symbol",
      text: isZh ? "双标的" : "Multi-Symbol",
      tooltip: isZh
        ? "需双标的输入的相关性例外指标"
        : "Dual-symbol correlation exception study",
    };
  }
  return null;
}

function createPhysicalExceptionBadgeElement(
  doc: Document,
  nativeType: string,
  locale: WorkbenchLocale,
): HTMLElement | null {
  const info = getPhysicalExceptionLabel(nativeType, locale);
  if (!info) return null;
  const el = doc.createElement("span");
  el.className = `talaria-indicator-badge badge-exception-${info.kind}`;
  el.dataset.exception = info.kind;
  el.textContent = info.text;
  el.title = info.tooltip;
  el.style.border = "1px solid rgba(148, 163, 184, 0.4)";
  el.style.background = "rgba(148, 163, 184, 0.12)";
  el.style.color = "var(--vela-fg-muted, var(--talaria-muted))";
  return el;
}

/**
 * Resolves an `IndicatorAlertPrefill` payload from a chart indicator handle,
 * freezing a snapshot of that instance's current parameters. Returns `null`
 * for physically exempt studies (`volume`, `vpvr`, `correlation-*`) and
 * non-series overlays/scripts.
 */
export function resolveLegendIndicatorAlertPrefill(
  handle: Pick<IndicatorHandle, "id" | "title" | "source" | "nativeType" | "inputValues">,
  plugins: readonly PluginDescriptor[],
  locale: WorkbenchLocale,
): IndicatorAlertPrefill | null {
  if (handle.source !== undefined || !handle.nativeType) {
    return null;
  }
  if (isExemptChartIndicatorNativeType(handle.nativeType)) {
    return null;
  }
  const corePluginId = nativeTypeToCorePlugin(handle.nativeType);
  const pluginId =
    corePluginId ??
    (!handle.nativeType.startsWith("talaria.") ? toClassicPluginId(handle.nativeType) : null);
  if (!pluginId) {
    return null;
  }
  if (!hasAlertableSeriesCapability(pluginId, plugins)) {
    return null;
  }
  const plugin = plugins.find((p) => p.manifest.id === pluginId);
  const seriesKey = resolvePrimarySeriesKey(pluginId, plugins);
  let rawInputs: Record<string, unknown> = {};
  try {
    rawInputs = typeof handle.inputValues === "function" ? { ...handle.inputValues() } : {};
  } catch {
    rawInputs = {};
  }
  const params = plugin?.manifest.paramsSchema
    ? velaInputsToCoreParams(
        plugin.manifest.paramsSchema,
        rawInputs as Parameters<typeof velaInputsToCoreParams>[1],
      )
    : { ...rawInputs };
  const displayName = localizePluginDisplayName(
    locale,
    pluginId,
    plugin?.manifest.displayName ?? handle.title,
  );
  return {
    pluginId,
    ...(seriesKey ? { seriesKey } : {}),
    params,
    displayName,
  };
}

function findLegendIndicatorContext(
  indicator: LegendIndicatorInfo,
  ctx?: WidgetContext,
): { readonly state: ChromeHostState; readonly handle: IndicatorHandle } | null {
  const tryChart = (
    chart: Vela | undefined,
    state: ChromeHostState,
  ): { readonly state: ChromeHostState; readonly handle: IndicatorHandle } | null => {
    if (!chart || typeof chart.indicators !== "function") return null;
    try {
      const found = chart.indicators().find((h) => h.id === indicator.id);
      if (found) return { state, handle: found };
    } catch {
      // Ignore mock chart differences
    }
    return null;
  };

  if (ctx) {
    const directState = hostStateMap.get(ctx.host) ?? Array.from(activeHostStates)[0];
    if (directState) {
      const hit = tryChart(ctx.chart, directState);
      if (hit) return hit;
    }
  }

  for (const state of activeHostStates) {
    const callbackCharts = state.callbacks.resolveCharts?.() ?? [];
    for (const chart of callbackCharts) {
      const hit = tryChart(chart, state);
      if (hit) return hit;
    }
    const lastHit = tryChart(state.lastCtx?.chart, state);
    if (lastHit) return lastHit;
  }

  return null;
}

function getOriginBadgeText(origin: PluginOrigin, locale: WorkbenchLocale): string {
  const isZh = locale === "zh-CN";
  switch (origin) {
    case "BUILTIN":
      return isZh ? "内置" : "Built-in";
    case "HUMAN":
      return isZh ? "人工" : "Human";
    case "AI":
      return "AI";
  }
}

function createOriginBadgeElement(
  doc: Document,
  origin: PluginOrigin,
  locale: WorkbenchLocale,
): HTMLElement {
  const el = doc.createElement("span");
  el.className = `talaria-indicator-badge badge-origin-${origin.toLowerCase()}`;
  el.dataset.origin = origin;
  el.textContent = getOriginBadgeText(origin, locale);
  return el;
}

export function getSubpaneLabel(key: MarketDataSubpaneKey, locale: WorkbenchLocale): string {
  const isZh = locale === "zh-CN";
  switch (key as string) {
    case "oi":
      return isZh ? "持仓量 (USDT)" : "Open Interest (USDT)";
    case "rates":
      return isZh ? "资金费率 / 基差 (bps)" : "Funding / Basis (bps)";
    case "ratio":
      return isZh ? "大户多空比" : "Top Trader L/S Ratio";
    case "cvd-usd":
      return isZh ? "现货 vs 永续 CVD (USD)" : "Spot vs Perp CVD (USD)";
    default:
      return String(key);
  }
}

function getAlertsDockSectionLabel(section: AlertsDockSection, locale: WorkbenchLocale): string {
  const isZh = locale === "zh-CN";
  switch (section) {
    case "all":
      return isZh ? "全部" : "All";
    case "alerts":
      return isZh ? "预警规则" : "Alerts";
    case "triggers":
      return isZh ? "触发记录" : "Triggers";
    case "snapshots":
      return isZh ? "证据快照" : "Snapshots";
    case "audit":
      return isZh ? "审计日志" : "Audit";
  }
}

function getAlertsDockSectionCount(
  section: AlertsDockSection,
  snapshot: TalariaChromeSnapshot,
): number | null {
  switch (section) {
    case "all":
      return null;
    case "alerts":
      return snapshot.activeAlertCount;
    case "triggers":
      return snapshot.triggerCount;
    case "snapshots":
      return snapshot.snapshotCount;
    case "audit":
      return snapshot.auditCount;
  }
}

function emitPortals(state: ChromeHostState): void {
  state.callbacks.onPortalsChange?.({ ...state.portals });
}

function emitAlertsDockState(state: ChromeHostState): void {
  state.callbacks.onAlertsDockStateChange?.({
    open: state.alertsDockOpen,
    section: state.alertsDockSection,
    highlighted: state.alertsDockHighlighted,
    unreadCount: state.alertsDockUnreadCount,
    covered: state.alertsDockCovered,
  });
}

function setTopbarActionLabel(btn: HTMLButtonElement, label: string): void {
  const textNode = Array.from(btn.childNodes).find((n) => n.nodeType === Node.TEXT_NODE);
  if (textNode) {
    textNode.textContent = label;
  } else {
    btn.appendChild(btn.ownerDocument.createTextNode(label));
  }
}

function syncSidebarBadge(state: ChromeHostState): void {
  const watchedCount = state.snapshot.watchedInstrumentIds?.length ?? 0;
  state.sidebarCtl?.setBadge(TALARIA_SIDE_PANEL_IDS.watchlist, watchedCount > 0 ? watchedCount : null);
  const count = state.snapshot.pendingDraftCount;
  state.sidebarCtl?.setBadge(TALARIA_SIDE_PANEL_IDS.drafts, count > 0 ? count : null);
  const activeRounds = state.snapshot.activeRoundCount ?? 0;
  state.sidebarCtl?.setBadge(TALARIA_SIDE_PANEL_IDS.execution, activeRounds > 0 ? activeRounds : null);
  const pendingWakeups = state.snapshot.pendingWakeupCount ?? 0;
  state.sidebarCtl?.setBadge(TALARIA_SIDE_PANEL_IDS.collab, pendingWakeups > 0 ? pendingWakeups : null);
}

function ensureActionCaret(btn: HTMLButtonElement): void {
  if (btn.querySelector(".talaria-topbar-caret")) return;
  const caret = btn.ownerDocument.createElement("span");
  caret.className = "talaria-topbar-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.textContent = "▾";
  btn.appendChild(caret);
}

function setTopbarDropdownLabel(btn: HTMLButtonElement, label: string): void {
  const existing = btn.querySelector<HTMLElement>(".talaria-topbar-btn-label");
  if (existing) {
    existing.textContent = label;
    ensureActionCaret(btn);
    return;
  }
  for (const node of Array.from(btn.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      node.remove();
    }
  }
  const span = btn.ownerDocument.createElement("span");
  span.className = "talaria-topbar-btn-label";
  span.textContent = label;
  const caret = btn.querySelector(".talaria-topbar-caret");
  if (caret) {
    btn.insertBefore(span, caret);
  } else {
    btn.appendChild(span);
  }
  ensureActionCaret(btn);
}

function setTopbarLayersLabel(
  btn: HTMLButtonElement,
  label: string,
  countText: string | null,
): void {
  const doc = btn.ownerDocument;
  let wrapper = btn.querySelector<HTMLElement>(".talaria-topbar-btn-label");
  if (!wrapper) {
    for (const node of Array.from(btn.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        node.remove();
      }
    }
    wrapper = doc.createElement("span");
    wrapper.className = "talaria-topbar-btn-label";
    const caret = btn.querySelector(".talaria-topbar-caret");
    if (caret) {
      btn.insertBefore(wrapper, caret);
    } else {
      btn.appendChild(wrapper);
    }
  }
  const textSpan = doc.createElement("span");
  textSpan.className = "talaria-layers-text";
  textSpan.textContent = label;
  if (countText) {
    const countSpan = doc.createElement("span");
    countSpan.className = "talaria-layers-count";
    countSpan.textContent = countText;
    wrapper.replaceChildren(textSpan, doc.createTextNode(" "), countSpan);
  } else {
    wrapper.replaceChildren(textSpan);
  }
  ensureActionCaret(btn);
}

function syncIndicatorsButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.indicators}"]`,
  );
  if (!btn) return;
  const isZh = state.snapshot.locale === "zh-CN";
  const t = getWorkbenchMessages(state.snapshot.locale).toolbarMenus;
  const total = state.snapshot.plugins.length;
  const enabled = state.snapshot.plugins.filter((p) => isPluginDescriptorEnabled(p)).length;
  if (total > 0) {
    setTopbarActionLabel(btn, `${t.indicatorsShortLabel} ${enabled}/${total}`);
    const tip = t.indicatorsTooltipCount(enabled, total);
    btn.title = tip;
    btn.setAttribute("aria-label", tip);
  } else {
    const label = isZh ? "指标与插件" : "Indicators & Plugins";
    setTopbarActionLabel(btn, label);
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }
}

function syncLayersButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.layers}"]`,
  );
  if (!btn) return;
  const t = getWorkbenchMessages(state.snapshot.locale).toolbarMenus;
  const activeCount = state.snapshot.activeSourceCount ?? 3;
  const totalCount = state.snapshot.totalSourceCount ?? 3;
  const hasHidden = activeCount < totalCount;
  const countText = hasHidden ? `${activeCount}/${totalCount}` : null;
  setTopbarLayersLabel(btn, t.layersLabel, countText);
  btn.classList.toggle("is-filtered", hasHidden);
  btn.classList.toggle("is-open", state.snapshot.openTopbarMenu === "layers");
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", state.snapshot.openTopbarMenu === "layers" ? "true" : "false");
  btn.setAttribute(
    "aria-label",
    hasHidden ? t.layersHiddenAria(activeCount, totalCount) : t.layersMenuAria,
  );
  btn.title = hasHidden ? t.layersHiddenAria(activeCount, totalCount) : t.layersTitle;
}

function syncReplayButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.replay}"]`,
  );
  if (!btn) return;
  const t = getWorkbenchMessages(state.snapshot.locale).toolbarMenus;
  setTopbarDropdownLabel(btn, t.replayLabel);
  btn.classList.toggle("is-active", Boolean(state.snapshot.inBarReplay));
  btn.classList.toggle("is-open", state.snapshot.openTopbarMenu === "replay");
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", state.snapshot.openTopbarMenu === "replay" ? "true" : "false");
  btn.setAttribute("aria-label", t.replayMenuAria);
  btn.title = t.replayMenuTitle;
}

function syncFreezeSnapshotButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.freezeSnapshot}"]`,
  );
  if (!btn) return;
  const t = getWorkbenchMessages(state.snapshot.locale).toolbarMenus;
  const disabled = Boolean(state.snapshot.inSnapshotReplay);
  btn.disabled = disabled;
  const tip = disabled ? t.freezeSnapshotDisabledTooltip : t.freezeSnapshotLabel;
  btn.title = tip;
  btn.dataset.tooltip = tip;
  btn.setAttribute("aria-label", tip);
}

function syncMoreButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.more}"]`,
  );
  if (!btn) return;
  const t = getWorkbenchMessages(state.snapshot.locale).toolbarMenus;
  btn.classList.toggle("is-open", state.snapshot.openTopbarMenu === "more");
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", state.snapshot.openTopbarMenu === "more" ? "true" : "false");
  btn.setAttribute("aria-label", t.moreMenuAria);
  btn.title = t.moreMenuTitle;
}

function ensureTopbarSlots(state: ChromeHostState): void {
  const topbar = state.host.querySelector<HTMLElement>(".vela-widget-topbar");
  if (!topbar) return;
  const doc = topbar.ownerDocument;
  const leftHost = topbar.querySelector<HTMLElement>(".vela-widget-actions-left") ?? topbar;
  const rightHost = topbar.querySelector<HTMLElement>(".vela-widget-actions") ?? topbar;

  if (!state.trajectorySlot) {
    const slot = doc.createElement("span");
    slot.className = "talaria-topbar-slot talaria-topbar-trajectory-slot";
    slot.dataset.talariaSlot = "trajectory";
    state.trajectorySlot = slot;
  }
  const replayBtn = leftHost.querySelector<HTMLElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.replay}"]`,
  );
  const layersBtn = leftHost.querySelector<HTMLElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.layers}"]`,
  );
  if (state.trajectorySlot.parentElement !== leftHost) {
    if (replayBtn) {
      leftHost.insertBefore(state.trajectorySlot, replayBtn);
    } else if (layersBtn && layersBtn.nextSibling) {
      leftHost.insertBefore(state.trajectorySlot, layersBtn.nextSibling);
    } else {
      leftHost.appendChild(state.trajectorySlot);
    }
  }

  if (!state.wakeupSlot) {
    const slot = doc.createElement("span");
    slot.className = "talaria-topbar-slot talaria-topbar-wakeup-slot";
    slot.dataset.talariaSlot = "wakeup";
    state.wakeupSlot = slot;
  }
  const watchBtn = rightHost.querySelector<HTMLElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.toggleWatch}"]`,
  );
  if (state.wakeupSlot.parentElement !== rightHost) {
    if (watchBtn) {
      rightHost.insertBefore(state.wakeupSlot, watchBtn);
    } else if (rightHost.firstChild) {
      rightHost.insertBefore(state.wakeupSlot, rightHost.firstChild);
    } else {
      rightHost.appendChild(state.wakeupSlot);
    }
  }

  if (!state.topbarMenuHost || state.topbarMenuHost.parentElement !== state.host) {
    if (!state.topbarMenuHost) {
      const menuHost = doc.createElement("div");
      menuHost.className = "talaria-topbar-portal-host";
      menuHost.dataset.talariaSlot = "topbar-menus";
      state.topbarMenuHost = menuHost;
    }
    state.host.appendChild(state.topbarMenuHost);
  }

  const nextPortals: TalariaChromePortals = {
    ...state.portals,
    trajectorySlot: state.trajectorySlot,
    wakeupSlot: state.wakeupSlot,
    topbarMenuHost: state.topbarMenuHost,
  };
  if (
    state.portals.trajectorySlot !== nextPortals.trajectorySlot ||
    state.portals.wakeupSlot !== nextPortals.wakeupSlot ||
    state.portals.topbarMenuHost !== nextPortals.topbarMenuHost
  ) {
    state.portals = nextPortals;
    emitPortals(state);
  }
}

function syncTopbarChartEventsButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(".vela-widget-alerts");
  if (!btn) return;
  const isZh = state.snapshot.locale === "zh-CN";
  btn.dataset.talariaRole = "chart-events";
  btn.setAttribute(
    "aria-label",
    isZh ? "图内事件（各图指标脚本事件）" : "Chart Events (per-chart script events)",
  );
}

function syncAllTopbarControls(state: ChromeHostState): void {
  syncIndicatorsButton(state);
  syncLayersButton(state);
  syncReplayButton(state);
  syncWatchButton(state);
  syncFreezeSnapshotButton(state);
  syncMoreButton(state);
  syncTopbarChartEventsButton(state);
}

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return Boolean(target.closest('[contenteditable=""], [contenteditable="true"]'));
}

function isDesktopHost(ctx: WidgetContext): boolean {
  return ctx?.host?.dataset?.layout !== "mobile";
}

function isMobileHost(ctx: WidgetContext): boolean {
  return ctx?.host?.dataset?.layout === "mobile";
}

export function getTalariaTopbarActionAnchor(
  host: HTMLElement,
  actionId: string,
): HTMLElement | null {
  return host.querySelector<HTMLElement>(`[data-action-id="${actionId}"]`);
}

function syncWatchButton(state: ChromeHostState): void {
  const btn = state.host.querySelector<HTMLButtonElement>(
    `[data-action-id="${TALARIA_ACTION_IDS.toggleWatch}"]`,
  );
  if (!btn) return;
  const isZh = state.snapshot.locale === "zh-CN";
  const watched = Boolean(state.snapshot.isCurrentInstrumentWatched);
  const instrumentId = state.snapshot.instrumentId || "";
  btn.dataset.watched = watched ? "true" : "false";
  btn.setAttribute("aria-pressed", watched ? "true" : "false");
  btn.classList.toggle("is-watched", watched);
  const label = watched ? (isZh ? "已关注" : "Watching") : isZh ? "关注" : "Watch";
  const tip = watched
    ? isZh
      ? `已将 ${instrumentId} 加入人工观察清单（点击移出）`
      : `${instrumentId} is in Human Watchlist (click to remove)`
    : isZh
      ? `将 ${instrumentId} 加入人工观察清单`
      : `Add ${instrumentId} to Human Watchlist`;
  btn.setAttribute("aria-label", `${label} · ${instrumentId}`);
  btn.title = tip;
  btn.dataset.tooltip = tip;
}

function syncDockStripUI(state: ChromeHostState): void {
  const strip = state.dockStrip;
  if (!strip) return;
  const isZh = state.snapshot.locale === "zh-CN";
  const open = state.alertsDockOpen;

  strip.rootEl.hidden = strip.mountedInBottombar && !open;
  strip.barEl.hidden = strip.mountedInBottombar && !open;
  strip.rootEl.classList.toggle("is-bottombar-mounted", strip.mountedInBottombar);
  strip.rootEl.dataset.open = open ? "true" : "false";
  strip.rootEl.dataset.highlighted = state.alertsDockHighlighted ? "true" : "false";
  strip.rootEl.classList.toggle("is-open", open);
  strip.rootEl.classList.toggle("is-highlighted", state.alertsDockHighlighted);

  strip.toggleBtn.classList.toggle("is-open", open);
  strip.toggleBtn.classList.toggle("is-highlighted", state.alertsDockHighlighted);
  strip.toggleBtn.setAttribute("aria-expanded", open ? "true" : "false");
  strip.chevronEl.textContent = open ? "▾" : "▸";
  strip.titleEl.textContent = isZh ? "预警与审计" : "Alerts & Audit";

  const { activeAlertCount, triggerCount, snapshotCount, auditCount } = state.snapshot;
  const totalCount = activeAlertCount + triggerCount + snapshotCount + auditCount;
  const breakdown = isZh
    ? `规则 ${activeAlertCount} · 触发 ${triggerCount} · 快照 ${snapshotCount} · 审计 ${auditCount}`
    : `${activeAlertCount} alerts · ${triggerCount} triggers · ${snapshotCount} snapshots · ${auditCount} audit`;

  strip.countsEl.hidden = open;
  strip.countsEl.textContent = strip.mountedInBottombar
    ? isZh
      ? `累计 ${totalCount}`
      : `Total ${totalCount}`
    : breakdown;

  if (state.alertsDockHighlighted) {
    strip.highlightBadgeEl.hidden = false;
    strip.highlightBadgeEl.textContent =
      state.alertsDockUnreadCount > 0
        ? isZh
          ? `新 ${state.alertsDockUnreadCount}`
          : `New ${state.alertsDockUnreadCount}`
        : isZh
          ? "新"
          : "New";
  } else {
    strip.highlightBadgeEl.hidden = true;
    strip.highlightBadgeEl.textContent = "";
  }

  const tip = isZh
    ? `预警与审计（后台规则、触发、快照与审计，独立于工具栏「图内事件」铃铛）\n${breakdown}${
        state.alertsDockUnreadCount > 0 ? `\n未读新触发：${state.alertsDockUnreadCount}` : ""
      }`
    : `Alerts & Audit (background rules, triggers, snapshots & audit; separate from toolbar Chart Events bell)\n${breakdown}${
        state.alertsDockUnreadCount > 0 ? `\nNew triggers: ${state.alertsDockUnreadCount}` : ""
      }`;
  strip.toggleBtn.title = tip;
  strip.toggleBtn.dataset.tooltip = tip;
  strip.toggleBtn.setAttribute("aria-label", isZh ? "预警与审计" : "Alerts & Audit");

  strip.sectionBarEl.hidden = !open;
  for (const btn of Array.from(strip.sectionBarEl.querySelectorAll<HTMLButtonElement>("button"))) {
    const sec = btn.dataset.section as AlertsDockSection | undefined;
    if (!sec) continue;
    const label = getAlertsDockSectionLabel(sec, state.snapshot.locale);
    const count = getAlertsDockSectionCount(sec, state.snapshot);
    btn.textContent = count === null ? label : `${label} ${count}`;
    const active = sec === state.alertsDockSection;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }

  strip.coverBtn.hidden = !open;
  strip.coverBtn.textContent = state.alertsDockCovered
    ? isZh
      ? "还原"
      : "Restore"
    : isZh
      ? "最大化"
      : "Expand";
  strip.coverBtn.setAttribute("aria-pressed", state.alertsDockCovered ? "true" : "false");

  strip.bodyEl.hidden = !open;
}

function createDockStripElements(state: ChromeHostState, ctx: WidgetContext): DockStripElements {
  const doc = ctx.host.ownerDocument;
  const rootEl = doc.createElement("section");
  rootEl.className = "talaria-alerts-dock";
  rootEl.dataset.testid = "vela-alerts-dock";

  const barEl = doc.createElement("div");
  barEl.className = "talaria-alerts-dock-bar";
  barEl.dataset.testid = "vela-alerts-dock-bar";

  const toggleBtn = doc.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "talaria-alerts-dock-toggle";
  toggleBtn.dataset.testid = "vela-alerts-dock-toggle";

  const iconEl = doc.createElement("span");
  iconEl.className = "talaria-alerts-dock-icon";
  iconEl.setAttribute("aria-hidden", "true");
  iconEl.innerHTML = TALARIA_ALERTS_AUDIT_SVG;

  const chevronEl = doc.createElement("span");
  chevronEl.className = "talaria-alerts-dock-chevron";
  chevronEl.dataset.testid = "vela-alerts-dock-chevron";
  chevronEl.setAttribute("aria-hidden", "true");
  chevronEl.textContent = "▸";

  const titleEl = doc.createElement("span");
  titleEl.className = "talaria-alerts-dock-title";

  const highlightBadgeEl = doc.createElement("span");
  highlightBadgeEl.className = "talaria-alerts-dock-highlight-badge";
  highlightBadgeEl.dataset.testid = "vela-alerts-dock-highlight-badge";
  highlightBadgeEl.hidden = true;

  const countsEl = doc.createElement("span");
  countsEl.className = "talaria-alerts-dock-counts";
  countsEl.dataset.testid = "vela-alerts-dock-counts";

  toggleBtn.append(iconEl, titleEl, highlightBadgeEl, countsEl, chevronEl);

  const controlsEl = doc.createElement("div");
  controlsEl.className = "talaria-alerts-dock-controls";

  const sectionBarEl = doc.createElement("div");
  sectionBarEl.className = "talaria-alerts-dock-sections";
  sectionBarEl.dataset.testid = "vela-alerts-dock-sections";
  sectionBarEl.hidden = true;
  const sections: readonly AlertsDockSection[] = ["all", "alerts", "triggers", "snapshots", "audit"];
  for (const sec of sections) {
    const secBtn = doc.createElement("button");
    secBtn.type = "button";
    secBtn.className = "talaria-alerts-dock-sec-btn";
    secBtn.dataset.section = sec;
    secBtn.dataset.testid = `vela-alerts-dock-sec-${sec}`;
    secBtn.addEventListener("click", () => {
      state.alertsDockSection = sec;
      state.alertsDockOpen = true;
      state.alertsDockHighlighted = false;
      state.alertsDockUnreadCount = 0;
      syncDockStripUI(state);
      emitAlertsDockState(state);
    });
    sectionBarEl.appendChild(secBtn);
  }

  const coverBtn = doc.createElement("button");
  coverBtn.type = "button";
  coverBtn.className = "talaria-alerts-dock-cover-btn";
  coverBtn.dataset.testid = "vela-alerts-dock-cover";

  controlsEl.append(sectionBarEl, coverBtn);

  const bottombar = ctx.host.querySelector<HTMLElement>(".vela-widget-bottombar");
  let mountedInBottombar = false;
  let bottombarSepEl: HTMLElement | null = null;
  if (bottombar) {
    for (const stale of Array.from(
      bottombar.querySelectorAll(
        "[data-talaria-alerts-dock-sep], [data-talaria-alerts-dock-trigger]",
      ),
    )) {
      stale.remove();
    }
    bottombarSepEl = doc.createElement("span");
    bottombarSepEl.className = "talaria-bb-sep";
    bottombarSepEl.dataset.talariaAlertsDockSep = "true";
    bottombarSepEl.setAttribute("aria-hidden", "true");
    toggleBtn.dataset.talariaAlertsDockTrigger = "true";
    toggleBtn.classList.add("is-in-bottombar");
    bottombar.append(bottombarSepEl, toggleBtn);
    mountedInBottombar = true;
    barEl.append(controlsEl);
  } else {
    barEl.append(toggleBtn, controlsEl);
  }

  const bodyEl = doc.createElement("div");
  bodyEl.className = "talaria-alerts-dock-body";
  bodyEl.dataset.testid = "vela-alerts-dock-body";
  bodyEl.hidden = true;

  rootEl.append(barEl, bodyEl);

  const dockedStrip = ctx.dockStrip(rootEl, { position: "below-bottombar" });

  toggleBtn.addEventListener("click", () => {
    setTalariaAlertsDockOpen(state.host, !state.alertsDockOpen);
  });

  coverBtn.addEventListener("click", () => {
    state.alertsDockCovered = !state.alertsDockCovered;
    dockedStrip.cover(state.alertsDockCovered);
    syncDockStripUI(state);
    emitAlertsDockState(state);
  });

  return {
    rootEl,
    barEl,
    toggleBtn,
    iconEl,
    chevronEl,
    titleEl,
    countsEl,
    highlightBadgeEl,
    sectionBarEl,
    coverBtn,
    bodyEl,
    dockedStrip,
    mountedInBottombar,
    bottombarSepEl,
  };
}

function getEffectiveLatestPrice(state: ChromeHostState, ctx: WidgetContext): number | null {
  if (state.snapshot.latestPrice) {
    const parsed = Number(state.snapshot.latestPrice);
    if (Number.isFinite(parsed)) return parsed;
  }
  const chartWithBars = ctx.chart as unknown as {
    bars?: () => ReadonlyArray<{ readonly close?: number }>;
  };
  const bars = typeof chartWithBars.bars === "function" ? chartWithBars.bars() : [];
  const lastClose = bars[bars.length - 1]?.close;
  return typeof lastClose === "number" && Number.isFinite(lastClose) ? lastClose : null;
}

function formatPriceInput(price: number): string {
  if (!Number.isFinite(price)) return "";
  return String(Number(price.toFixed(8)));
}

function openQuickPriceAlertDialog(
  state: ChromeHostState,
  ctx: WidgetContext,
  initialPrice: number | null,
): void {
  state.priceAlertDialog?.destroy();
  const isZh = state.snapshot.locale === "zh-CN";
  if (!ctx.host.classList.contains("vela-ui")) {
    ensureUIHost(ctx.host);
  }
  const doc = ctx.host.ownerDocument;

  const dialog = new Dialog({
    title: isZh ? "快捷创建价格预警" : "Quick Price Alert",
    host: ctx.host,
    i18n: ctx.i18n,
    closeOnInteractOutside: true,
    closeOnEscape: true,
    className: "talaria-quick-alert-dialog",
    content: (body) => {
      const form = doc.createElement("form");
      form.className = "talaria-quick-alert-form";
      form.dataset.testid = "vela-quick-alert-form";

      const priceLabel = doc.createElement("label");
      priceLabel.textContent = isZh ? "触发价格" : "Target Price";
      const priceInput = doc.createElement("input");
      priceInput.type = "text";
      priceInput.className = "talaria-vela-input";
      priceInput.dataset.testid = "vela-quick-alert-price";
      priceInput.value = initialPrice !== null ? formatPriceInput(initialPrice) : "";
      priceLabel.appendChild(priceInput);

      const kindLabel = doc.createElement("label");
      kindLabel.textContent = isZh ? "触发方向" : "Condition";
      const kindSelect = doc.createElement("select");
      kindSelect.className = "talaria-vela-input";
      kindSelect.dataset.testid = "vela-quick-alert-kind";
      const optAbove = doc.createElement("option");
      optAbove.value = "price_cross_above";
      optAbove.textContent = isZh ? "上穿价格" : "Cross Above";
      const optBelow = doc.createElement("option");
      optBelow.value = "price_cross_below";
      optBelow.textContent = isZh ? "下穿价格" : "Cross Below";
      kindSelect.append(optAbove, optBelow);
      kindLabel.appendChild(kindSelect);

      const errorEl = doc.createElement("div");
      errorEl.className = "talaria-vela-form-error";
      errorEl.hidden = true;

      const actions = doc.createElement("div");
      actions.className = "talaria-vela-form-actions";
      const submitBtn = doc.createElement("button");
      submitBtn.type = "submit";
      submitBtn.className = "talaria-vela-btn talaria-vela-btn-primary";
      submitBtn.textContent = isZh ? "创建预警" : "Create Alert";
      actions.appendChild(submitBtn);

      form.append(priceLabel, kindLabel, errorEl, actions);
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        errorEl.hidden = true;
        const raw = priceInput.value.trim();
        if (!raw) {
          errorEl.textContent = isZh ? "请输入有效价格" : "Enter a valid price";
          errorEl.hidden = false;
          return;
        }
        try {
          const dec = assertDecimalStr(raw);
          const kind = kindSelect.value as "price_cross_above" | "price_cross_below";
          const sym = ctx.symbol || state.snapshot.instrumentId || (isZh ? "当前市场" : "Market");
          const name = `${sym} ${kind === "price_cross_above" ? ">=" : "<="} ${dec}`;
          void submitQuickPriceAlert(state, ctx, { name, kind, value: dec }).then((ok) => {
            if (ok) dialog.hide();
          });
        } catch (err) {
          errorEl.textContent = err instanceof Error ? err.message : String(err);
          errorEl.hidden = false;
        }
      });
      body.appendChild(form);
    },
  });

  state.priceAlertDialog = dialog;
  dialog.show();
}

async function submitQuickPriceAlert(
  state: ChromeHostState,
  ctx: WidgetContext,
  input: TalariaQuickPriceAlertInput,
): Promise<boolean> {
  const isZh = state.snapshot.locale === "zh-CN";
  if (!state.callbacks.onCreatePriceAlert) {
    ctx.toast(
      isZh ? "当前上下文不支持创建预警" : "Alert creation unavailable in this view",
      "error",
    );
    return false;
  }
  try {
    await state.callbacks.onCreatePriceAlert(input);
    ctx.toast(
      isZh ? `已创建价格预警：${input.value}` : `Created price alert @ ${input.value}`,
      "success",
    );
    return true;
  } catch (err) {
    ctx.toast(err instanceof Error ? err.message : String(err), "error");
    return false;
  }
}

function handleQuickPriceAlertAction(state: ChromeHostState, ctx: WidgetContext): void {
  const pointerPrice = ctx.pointer?.price;
  if (typeof pointerPrice === "number" && Number.isFinite(pointerPrice)) {
    const formatted = assertDecimalStr(formatPriceInput(pointerPrice));
    const latest = getEffectiveLatestPrice(state, ctx);
    const kind: "price_cross_above" | "price_cross_below" =
      latest !== null && pointerPrice < latest ? "price_cross_below" : "price_cross_above";
    const sym = ctx.symbol || state.snapshot.instrumentId || (state.snapshot.locale === "zh-CN" ? "当前市场" : "Market");
    const name = `${sym} ${kind === "price_cross_above" ? ">=" : "<="} ${formatted}`;
    void submitQuickPriceAlert(state, ctx, { name, kind, value: formatted });
    return;
  }
  openQuickPriceAlertDialog(state, ctx, getEffectiveLatestPrice(state, ctx));
}

function matchesSearch(query: string, fields: ReadonlyArray<string | undefined>): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some((field) => field !== undefined && field.toLowerCase().includes(q));
}

function createIndicatorsDialogController(
  state: ChromeHostState,
  mountCtx: WidgetContext,
): IndicatorsDialogController {
  if (!mountCtx.host.classList.contains("vela-ui")) {
    ensureUIHost(mountCtx.host);
  }
  const doc = mountCtx.host.ownerDocument;

  const root = doc.createElement("div");
  root.className = "talaria-indicators-dialog-root";
  root.dataset.testid = "talaria-indicators-dialog";

  const searchWrap = doc.createElement("div");
  searchWrap.className = "talaria-indicators-search-wrap";
  const searchInput = doc.createElement("input");
  searchInput.type = "search";
  searchInput.className = "talaria-vela-input talaria-indicators-search";
  searchInput.dataset.testid = "talaria-indicator-search";
  const reloadBtn = doc.createElement("button");
  reloadBtn.type = "button";
  reloadBtn.className = "talaria-vela-btn talaria-vela-btn-ghost talaria-indicators-reload-btn";
  reloadBtn.dataset.testid = "talaria-reload-plugins-btn";
  reloadBtn.addEventListener("click", () => {
    if (!state.callbacks.onReloadPlugins) return;
    reloadBtn.disabled = true;
    void state.callbacks.onReloadPlugins().finally(() => {
      reloadBtn.disabled = false;
      renderDialog();
    });
  });
  searchWrap.append(searchInput, reloadBtn);

  const presetsWrap = doc.createElement("div");
  presetsWrap.className = "talaria-indicators-presets";
  presetsWrap.dataset.testid = "talaria-method-bundles";

  const tabsBar = doc.createElement("div");
  tabsBar.className = "talaria-indicators-tabs";
  tabsBar.setAttribute("role", "tablist");

  const originFilterBar = doc.createElement("div");
  originFilterBar.className = "talaria-indicators-origin-filters";
  originFilterBar.dataset.testid = "talaria-indicators-origin-filters";
  originFilterBar.setAttribute("role", "group");

  const listEl = doc.createElement("div");
  listEl.className = "talaria-indicators-list";
  listEl.dataset.testid = "talaria-indicators-list";

  root.append(searchWrap, presetsWrap, originFilterBar, tabsBar, listEl);

  let dialogOpen = false;
  let subscribedChart: WidgetContext["chart"] | null = null;
  let chartUnsubs: Array<() => void> = [];
  let nativeLoadSeq = 0;
  let lastNativeInstrumentKey = "";

  function unbindChartEvents(): void {
    for (const off of chartUnsubs) {
      try {
        off();
      } catch {
        // Ignore teardown errors
      }
    }
    chartUnsubs = [];
    subscribedChart = null;
  }

  function bindChartEvents(ctx: WidgetContext): void {
    const chart = ctx.chart;
    if (!chart || chart === subscribedChart) return;
    unbindChartEvents();
    const chartWithOn = chart as unknown as {
      on?: (event: string, handler: () => void) => () => void;
    };
    if (typeof chartWithOn.on !== "function") return;
    subscribedChart = chart;
    const refreshNatives = () => {
      if (!(dialog.open || dialogOpen)) return;
      void loadNativeStudies(controller.lastCtx ?? ctx, { silent: true });
    };
    for (const evt of ["indicator:added", "indicator:removed", "symbol:facts"] as const) {
      const off = chartWithOn.on(evt, refreshNatives);
      if (typeof off === "function") {
        chartUnsubs.push(off);
      }
    }
  }

  const dialog = new Dialog({
    title: getTalariaIndicatorsDialogTitle(state.snapshot.locale),
    host: mountCtx.host,
    i18n: mountCtx.i18n,
    closeOnInteractOutside: true,
    closeOnEscape: true,
    className: "talaria-indicators-dialog",
    content: root,
    onOpenChange: (open) => {
      dialogOpen = open;
      if (!open) {
        unbindChartEvents();
      }
    },
  });

  let lastRenderedSignature: string | null = null;

  function getDialogRenderSignature(): string {
    const snap = state.snapshot;
    const contractType =
      snap.activeInstrument?.contractType ??
      (snap.instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
    const pluginsSig = snap.plugins
      .map(
        (p) =>
          `${p.manifest.id}\0${p.manifest.version}\0${p.manifest.kind}\0${p.manifest.displayName}\0${p.manifest.description ?? ""}\0${p.origin ?? "BUILTIN"}\0${p.removable ? 1 : 0}\0${isPluginDescriptorEnabled(p)}\0${JSON.stringify(p.config?.params ?? {})}\0${JSON.stringify(p.manifest.paramsSchema ?? {})}`,
      )
      .join("\x01");
    return [
      snap.locale,
      snap.instrumentId,
      contractType,
      snap.inSnapshotReplay ? "1" : "0",
      snap.inBarReplay ? "1" : "0",
      state.callbacks.onReloadPlugins ? "1" : "0",
      state.callbacks.onToggleMarketDataSubpane ? "1" : "0",
      state.callbacks.onRemoveUserPlugin ? "1" : "0",
      snap.marketDataSubpanes.join(","),
      pluginsSig,
    ].join("\x02");
  }

  const controller: IndicatorsDialogController = {
    dialog,
    activeTab: "market-data",
    activeOriginFilter: "ALL",
    searchQuery: "",
    expandedPluginIds: new Set(),
    paramDrafts: new Map(),
    pendingPluginActions: new Map(),
    pendingBundleId: null,
    nativeStudies: [],
    loadingNatives: false,
    lastCtx: mountCtx,
    show(ctx: WidgetContext) {
      controller.lastCtx = ctx;
      dialogOpen = true;
      bindChartEvents(ctx);
      dialog.setI18n(ctx.i18n);
      void loadNativeStudies(ctx);
      renderDialog();
      dialog.show();
    },
    refresh() {
      if (!(dialog.open || dialogOpen)) return;
      const snap = state.snapshot;
      const contractType =
        snap.activeInstrument?.contractType ??
        (snap.instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
      const instrumentKey = `${snap.instrumentId}\0${contractType}`;
      if (instrumentKey !== lastNativeInstrumentKey) {
        void loadNativeStudies(controller.lastCtx ?? mountCtx, { silent: true });
      }
      if (getDialogRenderSignature() !== lastRenderedSignature) {
        renderDialog();
      }
    },
    destroy() {
      unbindChartEvents();
      controller.pendingPluginActions.clear();
      controller.pendingBundleId = null;
      lastRenderedSignature = null;
      dialogOpen = false;
      dialog.destroy();
    },
  };

  async function loadNativeStudies(
    ctx: WidgetContext,
    opts?: { readonly silent?: boolean },
  ): Promise<void> {
    const seq = ++nativeLoadSeq;
    const snap = state.snapshot;
    const contractType =
      snap.activeInstrument?.contractType ??
      (snap.instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
    lastNativeInstrumentKey = `${snap.instrumentId}\0${contractType}`;

    const chartAny = ctx.chart as unknown as {
      availableNativeIndicators?: () => Promise<NativeIndicatorInfo[]>;
    };
    if (typeof chartAny?.availableNativeIndicators !== "function") {
      controller.nativeStudies = [];
      controller.loadingNatives = false;
      renderDialog();
      return;
    }
    if (!opts?.silent && controller.nativeStudies.length === 0) {
      controller.loadingNatives = true;
      renderDialog();
    }
    try {
      const list = await chartAny.availableNativeIndicators();
      if (seq !== nativeLoadSeq) return;
      const all = Array.isArray(list) ? list : [];
      controller.nativeStudies = all.filter((item) => isBuiltInChartStudy(item));
    } catch {
      if (seq !== nativeLoadSeq) return;
      controller.nativeStudies = [];
    } finally {
      if (seq === nativeLoadSeq) {
        controller.loadingNatives = false;
        renderDialog();
      }
    }
  }

  function removeNativeStudyHandles(ctx: WidgetContext, type: string): void {
    const chartAny = ctx.chart as unknown as {
      indicators?: () => IndicatorHandle[];
    };
    if (typeof chartAny?.indicators === "function") {
      const handles = chartAny.indicators().filter((h) => h.nativeType === type);
      for (const handle of handles) {
        handle.remove();
      }
    }
  }

  function removeNativeStudy(ctx: WidgetContext, type: string): void {
    removeNativeStudyHandles(ctx, type);
    void loadNativeStudies(ctx, { silent: true });
  }

  async function applyMethodBundle(
    bundle: TalariaMethodBundle,
    mode: "enable" | "disable",
  ): Promise<void> {
    if (
      state.snapshot.inSnapshotReplay ||
      controller.pendingBundleId !== null ||
      controller.pendingPluginActions.size > 0 ||
      controller.loadingNatives
    ) {
      return;
    }
    const ctx = controller.lastCtx ?? mountCtx;
    controller.pendingBundleId = bundle.id;
    renderDialog();
    try {
      const nativeByType = new Map(controller.nativeStudies.map((s) => [s.type, s]));
      const pluginById = new Map(
        state.snapshot.plugins
          .filter((p) => !isClassicPluginDescriptor(p))
          .map((p) => [p.manifest.id, p]),
      );

      for (const spec of bundle.nativeStudies) {
        const study = nativeByType.get(spec.type);
        if (mode === "enable") {
          if (
            spec.type === "po3" &&
            (state.snapshot.inSnapshotReplay || state.snapshot.inBarReplay)
          ) {
            continue;
          }
          if (study && study.supported && !study.present) {
            ctx.addNativeIndicator(spec.type);
          }
        } else if (study?.present) {
          removeNativeStudyHandles(ctx, spec.type);
        }
      }

      const pluginUpdates: PluginConfigToggleUpdate[] = [];
      for (const pluginId of bundle.corePluginIds) {
        const plugin = pluginById.get(pluginId);
        if (!plugin) continue;
        const isEnabled = isPluginDescriptorEnabled(plugin);
        const params = plugin.config?.params ?? {};
        if (mode === "enable" && !isEnabled) {
          pluginUpdates.push({ pluginId, enabled: true, params });
        } else if (mode === "disable" && isEnabled) {
          pluginUpdates.push({ pluginId, enabled: false, params });
        }
      }

      if (pluginUpdates.length > 0) {
        if (state.callbacks.onTogglePluginsBatch) {
          await state.callbacks.onTogglePluginsBatch(pluginUpdates);
        } else if (state.callbacks.onTogglePlugin) {
          for (const upd of pluginUpdates) {
            await state.callbacks.onTogglePlugin(upd.pluginId, upd.enabled, upd.params);
          }
        }
      }
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      controller.pendingBundleId = null;
      await loadNativeStudies(ctx, { silent: true });
      renderDialog();
    }
  }

  function renderDialog(): void {
    lastRenderedSignature = getDialogRenderSignature();
    const locale = state.snapshot.locale;
    const isZh = locale === "zh-CN";
    dialog.titleEl.textContent = getTalariaIndicatorsDialogTitle(locale);
    searchInput.placeholder = isZh
      ? "搜索市场数据、技术指标、市场结构或交易信号…"
      : "Search market data, technical indicators, structure, or signals…";
    searchInput.setAttribute(
      "aria-label",
      isZh ? "搜索指标与插件" : "Search indicators and plugins",
    );
    reloadBtn.hidden = !state.callbacks.onReloadPlugins;
    reloadBtn.textContent = isZh ? "热重载" : "Reload";
    reloadBtn.title = isZh ? "重新加载内置核心插件与用户插件" : "Reload built-in and user plugins";

    const query = controller.searchQuery.trim();
    const isSearching = query.length > 0;

    const classicDescriptorByType = new Map<string, PluginDescriptor>();
    for (const p of state.snapshot.plugins) {
      if (isClassicPluginDescriptor(p) && p.manifest.id.startsWith("classic.")) {
        classicDescriptorByType.set(p.manifest.id.slice("classic.".length), p);
      }
    }

    const matchNative = (item: NativeIndicatorInfo, tabId: "market-data" | "technical" | "structure"): boolean => {
      const classicDesc = classicDescriptorByType.get(item.type);
      const exceptionZh = getPhysicalExceptionLabel(item.type, "zh-CN")?.text;
      const exceptionEn = getPhysicalExceptionLabel(item.type, "en")?.text;
      return matchesSearch(query, [
        item.title,
        item.type,
        classicDesc?.manifest.id,
        classicDesc?.manifest.displayName,
        classicDesc ? localizePluginDisplayName("zh-CN", classicDesc.manifest.id, classicDesc.manifest.displayName) : undefined,
        classicDesc ? localizePluginDisplayName("en", classicDesc.manifest.id, classicDesc.manifest.displayName) : undefined,
        getTabLabel(tabId, "zh-CN"),
        getTabLabel(tabId, "en"),
        getOriginBadgeText("BUILTIN", "zh-CN"),
        getOriginBadgeText("BUILTIN", "en"),
        exceptionZh,
        exceptionEn,
      ]);
    };

    const originFilter = controller.activeOriginFilter;
    const matchesOrigin = (origin: PluginOrigin): boolean =>
      originFilter === "ALL" || originFilter === origin;

    const originFilterOptions: ReadonlyArray<{
      readonly id: "ALL" | PluginOrigin;
      readonly labelZh: string;
      readonly labelEn: string;
    }> = [
      { id: "ALL", labelZh: "全部来源", labelEn: "All Sources" },
      { id: "BUILTIN", labelZh: "内置", labelEn: "Built-in" },
      { id: "HUMAN", labelZh: "人工", labelEn: "Human" },
      { id: "AI", labelZh: "AI", labelEn: "AI" },
    ];
    originFilterBar.setAttribute(
      "aria-label",
      isZh ? "按产出源筛选" : "Filter by output source",
    );
    originFilterBar.replaceChildren();
    for (const opt of originFilterOptions) {
      const pill = doc.createElement("button");
      pill.type = "button";
      const active = originFilter === opt.id;
      pill.className = `talaria-indicators-origin-pill${active ? " is-active" : ""}`;
      pill.dataset.originFilter = opt.id;
      pill.dataset.testid = `talaria-indicator-origin-filter-${opt.id}`;
      pill.setAttribute("aria-pressed", active ? "true" : "false");
      pill.textContent = isZh ? opt.labelZh : opt.labelEn;
      pill.addEventListener("click", () => {
        controller.activeOriginFilter = opt.id;
        renderDialog();
      });
      originFilterBar.appendChild(pill);
    }

    const marketNativeMatches = matchesOrigin("BUILTIN")
      ? controller.nativeStudies.filter(
          (item) => classifyNativeStudyTab(item) === "market-data" && matchNative(item, "market-data"),
        )
      : [];
    const technicalNativeMatches = matchesOrigin("BUILTIN")
      ? controller.nativeStudies.filter(
          (item) => classifyNativeStudyTab(item) === "technical" && matchNative(item, "technical"),
        )
      : [];
    const structureNativeMatches = matchesOrigin("BUILTIN")
      ? controller.nativeStudies.filter(
          (item) => classifyNativeStudyTab(item) === "structure" && matchNative(item, "structure"),
        )
      : [];

    const nonClassicPlugins = state.snapshot.plugins.filter((p) => !isClassicPluginDescriptor(p));
    const technicalPlugins = nonClassicPlugins.filter(
      (p) => classifyTalariaPluginTab(p) === "technical",
    );
    const structurePlugins = nonClassicPlugins.filter(
      (p) => classifyTalariaPluginTab(p) === "structure",
    );
    const signalPlugins = nonClassicPlugins.filter(
      (p) => classifyTalariaPluginTab(p) === "signal",
    );

    const contractType =
      state.snapshot.activeInstrument?.contractType ??
      (state.snapshot.instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
    const subpaneKeys =
      state.callbacks.onToggleMarketDataSubpane && matchesOrigin("BUILTIN")
        ? MARKET_DATA_SUBPANE_KEYS.filter((k) =>
            matchesSearch(query, [
              k,
              `market-data.${k}`,
              getSubpaneLabel(k, "zh-CN"),
              getSubpaneLabel(k, "en"),
              getTabLabel("market-data", "zh-CN"),
              getTabLabel("market-data", "en"),
              getOriginBadgeText("BUILTIN", "zh-CN"),
              getOriginBadgeText("BUILTIN", "en"),
            ]),
          )
        : [];

    const matchPlugin = (p: PluginDescriptor): boolean => {
      const origin: PluginOrigin = p.origin ?? "BUILTIN";
      if (!matchesOrigin(origin)) return false;
      const tabId = classifyTalariaPluginTab(p);
      return matchesSearch(query, [
        p.manifest.id,
        p.manifest.displayName,
        localizePluginDisplayName("zh-CN", p.manifest.id, p.manifest.displayName),
        localizePluginDisplayName("en", p.manifest.id, p.manifest.displayName),
        p.manifest.description,
        getTabLabel(tabId, "zh-CN"),
        getTabLabel(tabId, "en"),
        getOriginBadgeText(origin, "zh-CN"),
        getOriginBadgeText(origin, "en"),
      ]);
    };

    const technicalPluginMatches = technicalPlugins.filter(matchPlugin);
    const structurePluginMatches = structurePlugins.filter(matchPlugin);
    const signalPluginMatches = signalPlugins.filter(matchPlugin);

    const counts: Record<TalariaIndicatorTabId, number> = {
      "market-data": subpaneKeys.length + marketNativeMatches.length,
      technical: technicalNativeMatches.length + technicalPluginMatches.length,
      structure: structureNativeMatches.length + structurePluginMatches.length,
      signal: signalPluginMatches.length,
    };

    const tabOrder: readonly TalariaIndicatorTabId[] = [
      "market-data",
      "technical",
      "structure",
      "signal",
    ];
    tabsBar.replaceChildren();
    for (const tabId of tabOrder) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.role = "tab";
      btn.className = "talaria-indicators-tab-btn";
      btn.dataset.tabId = tabId;
      btn.dataset.testid = `talaria-indicator-tab-${tabId}`;
      const selected = !isSearching && controller.activeTab === tabId;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      btn.classList.toggle("is-active", selected);

      const labelSpan = doc.createElement("span");
      labelSpan.textContent = getTabLabel(tabId, locale);
      const countSpan = doc.createElement("span");
      countSpan.className = "talaria-tab-count";
      countSpan.textContent = String(counts[tabId]);
      btn.append(labelSpan, countSpan);

      btn.addEventListener("click", () => {
        controller.activeTab = tabId;
        if (controller.searchQuery) {
          controller.searchQuery = "";
          searchInput.value = "";
        }
        renderDialog();
      });
      tabsBar.appendChild(btn);
    }

    presetsWrap.hidden = isSearching;
    if (!isSearching) {
      presetsWrap.replaceChildren();
      const presetsHeader = doc.createElement("div");
      presetsHeader.className = "talaria-indicators-presets-header";
      const presetsTitle = doc.createElement("span");
      presetsTitle.textContent = isZh ? "方法套件" : "Method Bundles";
      presetsHeader.appendChild(presetsTitle);
      if (state.snapshot.inSnapshotReplay) {
        const replayBadge = doc.createElement("span");
        replayBadge.className = "talaria-indicators-presets-replay-badge";
        replayBadge.dataset.testid = "talaria-method-bundles-replay-badge";
        replayBadge.textContent = isZh ? "快照回放只读" : "Snapshot Replay (Read-Only)";
        presetsHeader.appendChild(replayBadge);
      }
      presetsWrap.appendChild(presetsHeader);

      const grid = doc.createElement("div");
      grid.className = "talaria-method-bundles-grid";

      const nativeByType = new Map(controller.nativeStudies.map((s) => [s.type, s]));
      const pluginById = new Map(nonClassicPlugins.map((p) => [p.manifest.id, p]));
      const bundleBlocked =
        state.snapshot.inSnapshotReplay ||
        controller.pendingBundleId !== null ||
        controller.loadingNatives ||
        controller.pendingPluginActions.size > 0;

      for (const bundle of TALARIA_METHOD_BUNDLES) {
        const totalCount = bundle.nativeStudies.length + bundle.corePluginIds.length;
        let activeCount = 0;
        for (const s of bundle.nativeStudies) {
          if (nativeByType.get(s.type)?.present) activeCount += 1;
        }
        for (const pid of bundle.corePluginIds) {
          const plugin = pluginById.get(pid);
          if (plugin && isPluginDescriptorEnabled(plugin)) activeCount += 1;
        }

        const isPending = controller.pendingBundleId === bundle.id;
        const card = doc.createElement("div");
        card.className = "talaria-method-bundle-card";
        card.dataset.testid = `talaria-bundle-card-${bundle.id}`;

        const head = doc.createElement("div");
        head.className = "talaria-method-bundle-head";
        const titleEl = doc.createElement("span");
        titleEl.className = "talaria-method-bundle-title";
        titleEl.textContent = isZh ? bundle.titleZh : bundle.titleEn;
        const countEl = doc.createElement("span");
        countEl.className = "talaria-method-bundle-count";
        countEl.dataset.testid = `talaria-bundle-count-${bundle.id}`;
        countEl.textContent = `${activeCount}/${totalCount}`;
        head.append(titleEl, countEl);

        const descEl = doc.createElement("div");
        descEl.className = "talaria-method-bundle-desc";
        descEl.textContent = isZh ? bundle.descriptionZh : bundle.descriptionEn;

        const actionsEl = doc.createElement("div");
        actionsEl.className = "talaria-method-bundle-actions";

        const enableBtn = doc.createElement("button");
        enableBtn.type = "button";
        enableBtn.className = "talaria-vela-btn talaria-vela-btn-primary";
        enableBtn.dataset.testid = `talaria-bundle-enable-${bundle.id}`;
        enableBtn.disabled = bundleBlocked;
        enableBtn.textContent = isPending
          ? isZh
            ? "处理中…"
            : "Applying…"
          : isZh
            ? "一键开启"
            : "Enable All";
        enableBtn.addEventListener("click", () => {
          void applyMethodBundle(bundle, "enable");
        });

        const disableBtn = doc.createElement("button");
        disableBtn.type = "button";
        disableBtn.className = "talaria-vela-btn talaria-vela-btn-secondary";
        disableBtn.dataset.testid = `talaria-bundle-disable-${bundle.id}`;
        disableBtn.disabled = bundleBlocked;
        disableBtn.textContent = isPending
          ? isZh
            ? "处理中…"
            : "Applying…"
          : isZh
            ? "一键关闭"
            : "Disable All";
        disableBtn.addEventListener("click", () => {
          void applyMethodBundle(bundle, "disable");
        });

        actionsEl.append(enableBtn, disableBtn);
        card.append(head, descEl, actionsEl);
        grid.appendChild(card);
      }

      presetsWrap.appendChild(grid);
    }

    const prevScrollTop = listEl.scrollTop;
    listEl.replaceChildren();

    const tabsToRender: readonly TalariaIndicatorTabId[] = isSearching
      ? tabOrder.filter((t) => counts[t] > 0)
      : [controller.activeTab];

    if (tabsToRender.length === 0) {
      const emptyEl = doc.createElement("div");
      emptyEl.className = "talaria-indicators-empty";
      emptyEl.dataset.testid = "talaria-indicators-empty";
      emptyEl.textContent = isZh
        ? "未找到匹配的指标或插件"
        : "No matching studies or plugins found";
      listEl.appendChild(emptyEl);
      listEl.scrollTop = prevScrollTop;
      return;
    }

    for (const tabId of tabsToRender) {
      if (isSearching) {
        const groupHeader = doc.createElement("div");
        groupHeader.className = "talaria-indicators-group-header";
        groupHeader.textContent = `${getTabLabel(tabId, locale)} (${counts[tabId]})`;
        listEl.appendChild(groupHeader);
      }

      if (tabId === "market-data") {
        if (subpaneKeys.length === 0 && marketNativeMatches.length === 0) {
          if (controller.loadingNatives) {
            const loadingEl = doc.createElement("div");
            loadingEl.className = "talaria-indicators-empty";
            loadingEl.textContent = isZh ? "正在加载市场数据组件…" : "Loading market data items…";
            listEl.appendChild(loadingEl);
            continue;
          }
          const emptyEl = doc.createElement("div");
          emptyEl.className = "talaria-indicators-empty";
          emptyEl.dataset.testid = "talaria-indicators-empty-market-data";
          emptyEl.textContent = isZh
            ? "当前暂无可用市场数据序列"
            : "No market data series available";
          listEl.appendChild(emptyEl);
          continue;
        }
        for (const key of subpaneKeys) {
          const available = isMarketDataSubpaneAvailable(key, contractType);
          const active = available && state.snapshot.marketDataSubpanes.includes(key);
          listEl.appendChild(buildRawSubpaneRow(key, available, active, locale));
        }
        for (const study of marketNativeMatches) {
          listEl.appendChild(buildNativeStudyRow(study, "market-data", locale));
        }
      } else {
        const nativeList =
          tabId === "technical"
            ? technicalNativeMatches
            : tabId === "structure"
              ? structureNativeMatches
              : [];
        const pluginList =
          tabId === "technical"
            ? technicalPluginMatches
            : tabId === "structure"
              ? structurePluginMatches
              : signalPluginMatches;

        if (nativeList.length === 0 && pluginList.length === 0) {
          if (controller.loadingNatives && (tabId === "technical" || tabId === "structure")) {
            const loadingEl = doc.createElement("div");
            loadingEl.className = "talaria-indicators-empty";
            loadingEl.textContent = isZh ? "正在加载内置指标…" : "Loading built-in studies…";
            listEl.appendChild(loadingEl);
            continue;
          }
          const emptyEl = doc.createElement("div");
          emptyEl.className = "talaria-indicators-empty";
          emptyEl.dataset.testid = `talaria-indicators-empty-${tabId}`;
          emptyEl.textContent = isZh
            ? "当前分类暂无指标或插件"
            : "No studies or plugins in this category";
          listEl.appendChild(emptyEl);
          continue;
        }

        for (const plugin of pluginList) {
          listEl.appendChild(buildCorePluginRow(plugin, tabId, locale));
        }
        for (const study of nativeList) {
          listEl.appendChild(buildNativeStudyRow(study, tabId, locale));
        }
      }
    }
    listEl.scrollTop = prevScrollTop;
  }

  function buildNativeStudyRow(
    study: NativeIndicatorInfo,
    tabId: TalariaIndicatorTabId,
    locale: WorkbenchLocale,
  ): HTMLElement {
    const isZh = locale === "zh-CN";
    const row = doc.createElement("div");
    row.className = `talaria-indicator-row ${study.present ? "is-enabled" : ""}`;
    row.style.minWidth = "0";
    row.dataset.testid = `talaria-native-row-${study.type}`;
    row.dataset.tab = tabId;
    row.dataset.route = "native";

    const infoCol = doc.createElement("div");
    infoCol.className = "talaria-indicator-info";
    infoCol.style.minWidth = "0";
    infoCol.style.flex = "1 1 160px";
    const titleEl = doc.createElement("span");
    titleEl.className = "talaria-indicator-title";
    titleEl.textContent = study.title;
    titleEl.title = study.title;
    titleEl.style.overflow = "hidden";
    titleEl.style.textOverflow = "ellipsis";
    titleEl.style.whiteSpace = "nowrap";
    titleEl.style.maxWidth = "100%";

    const metaRow = doc.createElement("div");
    metaRow.className = "talaria-indicator-meta";
    const originBadge = createOriginBadgeElement(doc, "BUILTIN", locale);
    const exceptionBadge = createPhysicalExceptionBadgeElement(doc, study.type, locale);
    const idLabel = doc.createElement("span");
    idLabel.className = "talaria-indicator-id";
    idLabel.textContent = study.type;
    if (exceptionBadge) {
      metaRow.append(originBadge, exceptionBadge, idLabel);
    } else {
      metaRow.append(originBadge, idLabel);
    }
    infoCol.append(titleEl, metaRow);

    const actionsEl = doc.createElement("div");
    actionsEl.className = "talaria-indicator-actions";

    if (!study.supported) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "talaria-vela-btn talaria-vela-btn-primary";
      btn.dataset.testid = `talaria-add-native-${study.type}`;
      btn.disabled = true;
      btn.textContent = isZh ? "不支持" : "Unsupported";
      actionsEl.appendChild(btn);
    } else {
      if (study.present) {
        const removeBtn = doc.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "talaria-vela-btn talaria-vela-btn-secondary";
        removeBtn.dataset.testid = `talaria-remove-native-${study.type}`;
        removeBtn.textContent = isZh ? "移除" : "Remove";
        removeBtn.addEventListener("click", () => {
          const ctx = controller.lastCtx ?? mountCtx;
          removeNativeStudy(ctx, study.type);
        });
        actionsEl.appendChild(removeBtn);
      }
      if (!study.present || study.multiInstance) {
        const isPo3ReplayBlocked =
          study.type === "po3" &&
          Boolean(state.snapshot.inSnapshotReplay || state.snapshot.inBarReplay);
        const addBtn = doc.createElement("button");
        addBtn.type = "button";
        addBtn.className = "talaria-vela-btn talaria-vela-btn-primary";
        addBtn.dataset.testid = `talaria-add-native-${study.type}`;
        addBtn.textContent = isPo3ReplayBlocked
          ? isZh
            ? "回放禁用"
            : "Replay Disabled"
          : isZh
            ? "添加"
            : "Add";
        if (isPo3ReplayBlocked) {
          addBtn.disabled = true;
          addBtn.title = isZh
            ? "快照回放或逐柱回放期间禁用添加 PO3"
            : "PO3 cannot be added during snapshot or bar replay";
        }
        addBtn.addEventListener("click", () => {
          if (
            study.type === "po3" &&
            (state.snapshot.inSnapshotReplay || state.snapshot.inBarReplay)
          ) {
            return;
          }
          const ctx = controller.lastCtx ?? mountCtx;
          ctx.addNativeIndicator(study.type);
          void loadNativeStudies(ctx, { silent: true });
        });
        actionsEl.appendChild(addBtn);
      }
    }

    row.append(infoCol, actionsEl);
    return row;
  }

  function buildRawSubpaneRow(
    key: MarketDataSubpaneKey,
    available: boolean,
    active: boolean,
    locale: WorkbenchLocale,
  ): HTMLElement {
    const isZh = locale === "zh-CN";
    const row = doc.createElement("div");
    row.className = `talaria-indicator-row ${active ? "is-enabled" : ""}`;
    row.style.minWidth = "0";
    row.dataset.testid = `talaria-raw-subpane-row-${key}`;
    row.dataset.tab = "market-data";
    row.dataset.route = "gateway";

    const infoCol = doc.createElement("div");
    infoCol.className = "talaria-indicator-info";
    infoCol.style.minWidth = "0";
    infoCol.style.flex = "1 1 160px";
    const titleEl = doc.createElement("span");
    titleEl.className = "talaria-indicator-title";
    const label = getSubpaneLabel(key, locale);
    titleEl.textContent = label;
    titleEl.title = label;
    titleEl.style.overflow = "hidden";
    titleEl.style.textOverflow = "ellipsis";
    titleEl.style.whiteSpace = "nowrap";
    titleEl.style.maxWidth = "100%";

    const metaRow = doc.createElement("div");
    metaRow.className = "talaria-indicator-meta";
    const originBadge = createOriginBadgeElement(doc, "BUILTIN", locale);
    const idLabel = doc.createElement("span");
    idLabel.className = "talaria-indicator-id";
    idLabel.textContent = `market-data.${key}`;
    metaRow.append(originBadge, idLabel);
    infoCol.append(titleEl, metaRow);

    const actionsEl = doc.createElement("div");
    actionsEl.className = "talaria-indicator-actions";

    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = `talaria-vela-btn ${active ? "talaria-vela-btn-secondary" : "talaria-vela-btn-primary"}`;
    btn.dataset.testid = `talaria-toggle-subpane-${key}`;
    btn.disabled = !available;
    btn.textContent = !available
      ? isZh
        ? "仅永续"
        : "Perp Only"
      : active
        ? isZh
          ? "已开启"
          : "Enabled"
        : isZh
          ? "开启"
          : "Enable";

    btn.addEventListener("click", () => {
      state.callbacks.onToggleMarketDataSubpane?.(key);
      controller.refresh();
    });

    actionsEl.appendChild(btn);
    row.append(infoCol, actionsEl);
    return row;
  }

  function buildCorePluginRow(
    plugin: PluginDescriptor,
    tabId: Exclude<TalariaIndicatorTabId, "market-data">,
    locale: WorkbenchLocale,
  ): HTMLElement {
    const isZh = locale === "zh-CN";
    const id = plugin.manifest.id;
    const enabled = isPluginDescriptorEnabled(plugin);
    const currentParams = plugin.config?.params ?? {};
    const displayName = localizePluginDisplayName(locale, id, plugin.manifest.displayName);
    const origin: PluginOrigin = plugin.origin ?? "BUILTIN";
    const isRemovable = plugin.removable === true && origin !== "BUILTIN";

    const wrapper = doc.createElement("div");
    wrapper.className = `talaria-indicator-card ${enabled ? "is-enabled" : "is-disabled"}`;
    wrapper.dataset.testid = `talaria-core-row-${id}`;
    wrapper.dataset.tab = tabId;
    wrapper.dataset.origin = origin;
    wrapper.dataset.route = "gateway";

    const row = doc.createElement("div");
    row.className = "talaria-indicator-row";
    row.style.minWidth = "0";

    const infoCol = doc.createElement("div");
    infoCol.className = "talaria-indicator-info";
    infoCol.style.minWidth = "0";
    infoCol.style.flex = "1 1 160px";
    const titleEl = doc.createElement("span");
    titleEl.className = "talaria-indicator-title";
    titleEl.textContent = displayName;
    titleEl.title = displayName;
    titleEl.style.overflow = "hidden";
    titleEl.style.textOverflow = "ellipsis";
    titleEl.style.whiteSpace = "nowrap";
    titleEl.style.maxWidth = "100%";

    const metaRow = doc.createElement("div");
    metaRow.className = "talaria-indicator-meta";
    const originBadge = createOriginBadgeElement(doc, origin, locale);
    const idLabel = doc.createElement("span");
    idLabel.className = "talaria-indicator-id";
    idLabel.textContent = id;
    metaRow.append(originBadge, idLabel);
    infoCol.append(titleEl, metaRow);

    const actionsEl = doc.createElement("div");
    actionsEl.className = "talaria-indicator-actions";

    const paramEntries = Object.entries(plugin.manifest.paramsSchema ?? {});
    if (paramEntries.length > 0) {
      const paramsBtn = doc.createElement("button");
      paramsBtn.type = "button";
      paramsBtn.className = "talaria-vela-btn talaria-vela-btn-ghost";
      paramsBtn.dataset.testid = `talaria-params-toggle-${id}`;
      paramsBtn.textContent = isZh ? "参数" : "Params";
      paramsBtn.addEventListener("click", () => {
        if (controller.expandedPluginIds.has(id)) {
          controller.expandedPluginIds.delete(id);
        } else {
          controller.expandedPluginIds.add(id);
        }
        renderDialog();
      });
      actionsEl.appendChild(paramsBtn);
    }

    const pendingAction = controller.pendingPluginActions.get(id);
    const toggleBtn = doc.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = `talaria-vela-btn ${enabled ? "talaria-vela-btn-secondary" : "talaria-vela-btn-primary"}`;
    toggleBtn.dataset.testid = `talaria-toggle-core-${id}`;
    toggleBtn.disabled = pendingAction !== undefined;
    toggleBtn.textContent =
      pendingAction === "disabling"
        ? isZh
          ? "停用中…"
          : "Disabling…"
        : pendingAction === "enabling"
          ? isZh
            ? "启用中…"
            : "Enabling…"
          : enabled
            ? isZh
              ? "停用"
              : "Disable"
            : isZh
              ? "启用"
              : "Enable";
    toggleBtn.addEventListener("click", () => {
      if (!state.callbacks.onTogglePlugin || controller.pendingPluginActions.has(id)) return;
      const action = enabled ? "disabling" : "enabling";
      controller.pendingPluginActions.set(id, action);
      toggleBtn.disabled = true;
      toggleBtn.textContent =
        action === "disabling"
          ? isZh
            ? "停用中…"
            : "Disabling…"
          : isZh
            ? "启用中…"
            : "Enabling…";
      void state.callbacks.onTogglePlugin(id, !enabled, currentParams).finally(() => {
        controller.pendingPluginActions.delete(id);
        renderDialog();
      });
    });
    actionsEl.appendChild(toggleBtn);

    if (isRemovable && state.callbacks.onRemoveUserPlugin) {
      const removeBtn = doc.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "talaria-vela-btn talaria-vela-btn-danger";
      removeBtn.dataset.testid = `talaria-remove-user-plugin-${id}`;
      removeBtn.textContent = isZh ? "移除" : "Remove";
      removeBtn.addEventListener("click", () => {
        removeBtn.disabled = true;
        void state.callbacks.onRemoveUserPlugin?.(id).finally(() => {
          renderDialog();
        });
      });
      actionsEl.appendChild(removeBtn);
    }

    row.append(infoCol, actionsEl);
    wrapper.appendChild(row);

    if (controller.expandedPluginIds.has(id) && paramEntries.length > 0) {
      const form = doc.createElement("form");
      form.className = "talaria-core-params-form";
      const draft = controller.paramDrafts.get(id) ?? {};

      for (const [key, spec] of paramEntries) {
        const fieldLabel = doc.createElement("label");
        fieldLabel.className = "talaria-core-param-row";
        const labelText = doc.createElement("span");
        labelText.textContent = localizePluginParamLabel(locale, key, spec.label, id);
        const inputEl = createParamInputElement(doc, key, spec, currentParams[key], draft[key], locale, (val) => {
          const nextDraft = { ...(controller.paramDrafts.get(id) ?? {}), [key]: val };
          controller.paramDrafts.set(id, nextDraft);
        });
        fieldLabel.append(labelText, inputEl);
        form.appendChild(fieldLabel);
      }

      const applyBtn = doc.createElement("button");
      applyBtn.type = "submit";
      applyBtn.className = "talaria-vela-btn talaria-vela-btn-primary";
      applyBtn.disabled = pendingAction !== undefined;
      applyBtn.textContent = isZh ? "应用参数" : "Apply";
      form.appendChild(applyBtn);

      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        if (!state.callbacks.onTogglePlugin || controller.pendingPluginActions.has(id)) return;
        controller.pendingPluginActions.set(id, "applying");
        applyBtn.disabled = true;
        toggleBtn.disabled = true;
        const nextParams = buildCoercedPluginParams(
          paramEntries,
          currentParams,
          controller.paramDrafts.get(id) ?? {},
        );
        void state.callbacks
          .onTogglePlugin(id, enabled, nextParams)
          .then(() => {
            controller.paramDrafts.delete(id);
          })
          .finally(() => {
            controller.pendingPluginActions.delete(id);
            renderDialog();
          });
      });

      wrapper.appendChild(form);
    }

    return wrapper;
  }

  const handleSearch = () => {
    controller.searchQuery = searchInput.value;
    renderDialog();
  };
  searchInput.addEventListener("input", handleSearch);
  searchInput.addEventListener("change", handleSearch);

  return controller;
}

function createParamInputElement(
  doc: Document,
  key: string,
  spec: PluginParamField,
  liveValue: unknown,
  draftValue: string | undefined,
  locale: WorkbenchLocale,
  onChange: (value: string) => void,
): HTMLElement {
  const initial = draftValue ?? (liveValue !== undefined ? String(liveValue) : spec.defaultValue !== undefined ? String(spec.defaultValue) : "");
  const msgs = getWorkbenchMessages(locale);
  if (spec.type === "enum") {
    const select = doc.createElement("select");
    select.className = "talaria-vela-input";
    select.name = key;
    for (const optVal of spec.options) {
      const opt = doc.createElement("option");
      opt.value = optVal;
      opt.textContent = localizePluginParamOption(locale, optVal);
      select.appendChild(opt);
    }
    select.value = initial;
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }
  if (spec.type === "boolean") {
    const select = doc.createElement("select");
    select.className = "talaria-vela-input";
    select.name = key;
    for (const optVal of ["true", "false"]) {
      const opt = doc.createElement("option");
      opt.value = optVal;
      opt.textContent = optVal === "true" ? msgs.booleanLabels.yes : msgs.booleanLabels.no;
      select.appendChild(opt);
    }
    select.value = initial === "true" || initial === "false" ? initial : "false";
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }
  const input = doc.createElement("input");
  input.type = "text";
  input.className = "talaria-vela-input";
  input.name = key;
  input.value = initial;
  input.addEventListener("input", () => onChange(input.value));
  input.addEventListener("change", () => onChange(input.value));
  return input;
}

function buildCoercedPluginParams(
  entries: ReadonlyArray<readonly [string, PluginParamField]>,
  currentParams: Record<string, unknown>,
  draft: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...currentParams };
  for (const [key, spec] of entries) {
    const raw = draft[key];
    if (raw === undefined) continue;
    if (spec.type === "integer") {
      const num = Number(raw.trim());
      if (Number.isSafeInteger(num)) out[key] = num;
    } else if (spec.type === "boolean") {
      out[key] = raw === "true";
    } else if (spec.type === "decimal") {
      out[key] = assertDecimalStr(raw.trim());
    } else {
      out[key] = raw.trim();
    }
  }
  return out;
}

function getTalariaIndicatorsDialogTitle(locale: WorkbenchLocale): string {
  return locale === "zh-CN" ? "指标与插件" : "Indicators & Plugins";
}

function ensureIndicatorsDialog(state: ChromeHostState, ctx: WidgetContext): IndicatorsDialogController {
  if (!state.indicatorsDialog) {
    state.indicatorsDialog = createIndicatorsDialogController(state, ctx);
  }
  return state.indicatorsDialog;
}

function registerPortalSidePanel(
  id: string,
  portalKey: "watchlist" | "drafts" | "research" | "microstructure" | "execution" | "collab",
  title: ReturnType<typeof msg>,
  icon: string,
  order: number,
  width: number,
  options?: { readonly overlay?: boolean },
): void {
  registerSidePanel({
    id,
    title,
    icon,
    order,
    width,
    resizable: true,
    minWidth: 280,
    maxWidth: 640,
    overlay: options?.overlay ?? true,
    maximizable: true,
    mount: (ctx, body) => {
      const state = getOrCreateHostState(ctx.host);
      const container = body.ownerDocument.createElement("div");
      container.className = "talaria-vela-portal-panel";
      container.dataset.talariaPanel = id;
      container.dataset.testid = `vela-portal-${portalKey}`;
      body.appendChild(container);
      state.portals = { ...state.portals, [portalKey]: container };
      emitPortals(state);
      return {
        destroy: () => {
          container.remove();
          if (state.portals[portalKey] === container) {
            state.portals = { ...state.portals, [portalKey]: null };
            emitPortals(state);
          }
        },
      };
    },
  });
}

/**
 * Idempotently register all Talaria VelaWorkspace chrome contributions:
 * - 3 right-hand side panels (Portal targets for Drafts, Research, Microstructure)
 * - Collapsible bottom Alerts & Audit dockStrip attachment
 * - Topbar actions (Downloads, Freeze Snapshot, Latching Stop) & context price-alert actions
 * - Unified `/` Indicators & Plugins 4-tab dialog overriding built-in `indicators` slot
 */
function mountBottombarIntradayRanges(
  state: ChromeHostState,
  ctx: WidgetContext,
): () => void {
  const bottombar = ctx.host.querySelector<HTMLElement>(".vela-widget-bottombar");
  if (!bottombar) return () => {};

  const doc = bottombar.ownerDocument;
  for (const entry of state.rangeTooltips.values()) {
    entry.tip.destroy();
  }
  state.rangeTooltips.clear();
  for (const stale of Array.from(bottombar.querySelectorAll("[data-talaria-range-id]"))) {
    stale.remove();
  }
  state.intradayRangeButtons.clear();

  const firstBuiltIn = bottombar.querySelector<HTMLButtonElement>(
    ".vela-bb-range:not([data-talaria-range-id])",
  );
  const created: HTMLButtonElement[] = [];

  for (const preset of TALARIA_INTRADAY_RANGE_PRESETS) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "vela-bb-range";
    btn.dataset.talariaRangeId = preset.id;
    btn.dataset.testid = `vela-bb-range-${preset.id}`;
    btn.textContent = preset.id;
    btn.addEventListener("click", () => {
      if (state.snapshot.inSnapshotReplay) {
        const isZh = state.snapshot.locale === "zh-CN";
        ctx.toast(
          isZh
            ? "快照回放只读模式下不可切换周期范围"
            : "Cannot change range during read-only snapshot replay",
          "info",
        );
        return;
      }
      setTalariaIntradayRangeActive(state.host, preset.id);
      void state.callbacks.onApplyIntradayRange?.(preset);
    });
    if (firstBuiltIn) {
      bottombar.insertBefore(btn, firstBuiltIn);
    } else {
      bottombar.appendChild(btn);
    }
    state.intradayRangeButtons.set(preset.id, btn);
    created.push(btn);
  }

  if (state.activeIntradayRangeId) {
    setTalariaIntradayRangeActive(state.host, state.activeIntradayRangeId);
  }

  ensureUIHost(state.host);
  for (const btn of Array.from(bottombar.querySelectorAll<HTMLButtonElement>(".vela-bb-range"))) {
    const rangeId = resolveBottombarRangeId(btn);
    const text = rangeId ? getBottombarRangeTooltip(rangeId, state.snapshot.locale) : null;
    if (!rangeId || !text) continue;
    btn.dataset.talariaRangeKey = rangeId;
    btn.setAttribute("aria-label", text);
    const tip = new Tooltip(btn, {
      content: text,
      host: state.host,
      openDelay: 120,
      closeDelay: 0,
      placement: "top",
    });
    state.rangeTooltips.set(rangeId, { btn, tip });
  }

  const onBottombarClick = (ev: MouseEvent) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const builtInBtn = target.closest<HTMLButtonElement>(
      ".vela-bb-range:not([data-talaria-range-id])",
    );
    if (builtInBtn) {
      setTalariaIntradayRangeActive(state.host, null);
    }
  };
  bottombar.addEventListener("click", onBottombarClick);

  return () => {
    bottombar.removeEventListener("click", onBottombarClick);
    for (const entry of state.rangeTooltips.values()) {
      entry.tip.destroy();
    }
    state.rangeTooltips.clear();
    for (const btn of created) {
      btn.remove();
    }
    state.intradayRangeButtons.clear();
  };
}

export function setTalariaIntradayRangeActive(host: HTMLElement, rangeId: string | null): void {
  const state = hostStateMap.get(host);
  if (state) {
    state.activeIntradayRangeId = rangeId;
    for (const [id, btn] of state.intradayRangeButtons) {
      if (rangeId !== null && id === rangeId) {
        btn.dataset.active = "1";
      } else {
        delete btn.dataset.active;
      }
    }
  }
  if (rangeId !== null) {
    for (const btn of Array.from(
      host.querySelectorAll<HTMLButtonElement>(".vela-widget-bottombar .vela-bb-range:not([data-talaria-range-id])"),
    )) {
      delete btn.dataset.active;
    }
  }
}

export function ensureTalariaWorkspaceChromeRegistered(): void {
  ensureIconsAndLocales();
  if (chromeRegistered) return;

  registerPortalSidePanel(
    TALARIA_SIDE_PANEL_IDS.watchlist,
    "watchlist",
    MSG_PANEL_WATCHLIST,
    "talaria-watchlist",
    20,
    340,
  );
  registerPortalSidePanel(
    TALARIA_SIDE_PANEL_IDS.drafts,
    "drafts",
    MSG_PANEL_DRAFTS,
    "talaria-drafts",
    30,
    340,
  );
  registerPortalSidePanel(
    TALARIA_SIDE_PANEL_IDS.research,
    "research",
    MSG_PANEL_RESEARCH,
    "talaria-research",
    40,
    380,
  );
  registerPortalSidePanel(
    TALARIA_SIDE_PANEL_IDS.microstructure,
    "microstructure",
    MSG_PANEL_MICROSTRUCTURE,
    "talaria-microstructure",
    50,
    340,
  );
  registerPortalSidePanel(
    TALARIA_SIDE_PANEL_IDS.execution,
    "execution",
    MSG_PANEL_EXECUTION,
    "talaria-execution",
    60,
    380,
  );
  registerPortalSidePanel(
    TALARIA_SIDE_PANEL_IDS.collab,
    "collab",
    MSG_PANEL_COLLAB,
    "talaria-collab",
    70,
    340,
    { overlay: false },
  );

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.indicators,
    target: "topbar",
    label: MSG_ACTION_INDICATORS,
    icon: "indicators",
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      const controller = ensureIndicatorsDialog(state, ctx);
      controller.show(ctx);
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.layers,
    target: "topbar",
    label: MSG_ACTION_LAYERS,
    icon: "talaria-layers",
    iconOnly: false,
    align: "left",
    mobile: "menu",
    order: 10,
    when: isDesktopHost,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      state.callbacks.onToggleTopbarMenu?.("layers");
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.replay,
    target: "topbar",
    label: MSG_ACTION_REPLAY,
    icon: "talaria-replay",
    iconOnly: false,
    align: "left",
    mobile: "menu",
    order: 20,
    when: isDesktopHost,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      state.callbacks.onToggleTopbarMenu?.("replay");
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.toggleWatch,
    target: "topbar",
    label: MSG_ACTION_TOGGLE_WATCH,
    icon: "talaria-watch-star",
    iconOnly: true,
    align: "right",
    order: 5,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      void state.callbacks.onToggleWatchCurrent?.();
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.downloads,
    target: "topbar",
    label: MSG_ACTION_DOWNLOADS,
    icon: "talaria-downloads",
    iconOnly: true,
    align: "right",
    order: 10,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.callbacks.onOpenDownloads?.();
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.freezeSnapshot,
    target: "topbar",
    label: MSG_ACTION_FREEZE_SNAPSHOT,
    icon: "talaria-snapshot",
    iconOnly: true,
    align: "right",
    order: 20,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      const isZh = state.snapshot.locale === "zh-CN";
      if (state.snapshot.inSnapshotReplay) {
        ctx.toast(
          isZh
            ? "快照回放只读模式下不可冻结新快照"
            : "Cannot freeze snapshot during read-only snapshot replay",
          "info",
        );
        return;
      }
      if (!state.callbacks.onFreezeSnapshot) {
        ctx.toast(isZh ? "冻结快照不可用" : "Snapshot freeze unavailable", "error");
        return;
      }
      void state.callbacks.onFreezeSnapshot().then((created) => {
        if (created) {
          ctx.toast(isZh ? "已冻结证据快照" : "Evidence snapshot frozen", "success");
        }
      });
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.more,
    target: "topbar",
    label: MSG_ACTION_MORE,
    icon: "talaria-more",
    iconOnly: true,
    align: "right",
    mobile: "menu",
    order: 30,
    when: isDesktopHost,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      state.callbacks.onToggleTopbarMenu?.("more");
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.exportPngMobile,
    target: "topbar",
    label: MSG_ACTION_EXPORT_PNG,
    icon: "talaria-export-png",
    align: "right",
    mobile: "menu",
    order: 31,
    when: isMobileHost,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.callbacks.onExportPng?.();
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.manageAiMobile,
    target: "topbar",
    label: MSG_ACTION_MANAGE_AI,
    icon: "talaria-more",
    align: "right",
    mobile: "menu",
    order: 32,
    when: (ctx) =>
      isMobileHost(ctx) && !getOrCreateHostState(ctx.host).snapshot.inSnapshotReplay,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.callbacks.onOpenManageAiDialog?.();
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.contextPriceAlertBody,
    target: "context:body",
    label: MSG_ACTION_PRICE_ALERT,
    icon: "talaria-bell",
    order: -50,
    when: (ctx) =>
      ctx.pointer?.paneKind === "price" &&
      ctx.pointer.price !== null &&
      Number.isFinite(ctx.pointer.price),
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      handleQuickPriceAlertAction(state, ctx);
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.contextPriceAlertAxis,
    target: "context:price-axis",
    label: MSG_ACTION_PRICE_ALERT,
    icon: "talaria-bell",
    order: -15,
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      handleQuickPriceAlertAction(state, ctx);
    },
  });

  registerWidgetAction({
    id: TALARIA_ACTION_IDS.contextWakeAiBody,
    target: "context:body",
    label: MSG_ACTION_WAKE_AI_BAR,
    icon: "talaria-connect",
    order: -45,
    when: (ctx) =>
      !getOrCreateHostState(ctx.host).snapshot.inSnapshotReplay &&
      ctx.pointer?.paneKind === "price" &&
      ctx.pointer.time !== null &&
      Number.isFinite(ctx.pointer.time),
    run: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      const time = ctx.pointer?.time;
      if (time !== null && time !== undefined && Number.isFinite(time)) {
        state.callbacks.onSelectWakeupBar?.(time);
      }
    },
  });

  registerWidgetAttachment({
    id: TALARIA_ATTACHMENT_IDS.chrome,
    mount: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      state.sidebarCtl = ctx.sidebar;
      syncSidebarBadge(state);

      const dockStrip = createDockStripElements(state, ctx);
      const cleanupIntradayRanges = mountBottombarIntradayRanges(state, ctx);
      const offFullscreen = ctx.fullscreen?.onDidChange?.((on) => {
        state.callbacks.onFullscreenChange?.(on);
      });
      state.callbacks.onFullscreenChange?.(Boolean(ctx.fullscreen?.isOn?.()));
      // Hide built-in camera PNG button so topbar keeps only the shield+camera Evidence Snapshot icon;
      // PNG export lives in `⋯ More` and preserves Mod+Alt+S via the scoped listener below.
      ctx.topbar.setVisible("screenshot", false);
      const win = ctx.host.ownerDocument.defaultView;
      const handleExportShortcut = (ev: KeyboardEvent) => {
        if (ev.defaultPrevented || ev.repeat) return;
        if (!(ev.metaKey || ev.ctrlKey) || !ev.altKey || ev.shiftKey) return;
        const isS = ev.key === "s" || ev.key === "S" || ev.code === "KeyS";
        if (!isS || isEditableShortcutTarget(ev.target)) return;
        ev.preventDefault();
        state.callbacks.onExportPng?.();
      };
      win?.addEventListener("keydown", handleExportShortcut);

      state.dockStrip = dockStrip;
      state.portals = { ...state.portals, alertsDockBody: dockStrip.bodyEl };
      ensureTopbarSlots(state);
      syncDockStripUI(state);
      syncAllTopbarControls(state);
      emitPortals(state);
      emitAlertsDockState(state);

      return () => {
        offFullscreen?.();
        state.callbacks.onFullscreenChange?.(false);
        win?.removeEventListener("keydown", handleExportShortcut);
        cleanupIntradayRanges();
        dockStrip.bottombarSepEl?.remove();
        if (dockStrip.mountedInBottombar) {
          dockStrip.toggleBtn.remove();
        }
        dockStrip.dockedStrip();
        state.trajectorySlot?.remove();
        state.wakeupSlot?.remove();
        state.topbarMenuHost?.remove();
        state.trajectorySlot = null;
        state.wakeupSlot = null;
        state.topbarMenuHost = null;
        if (state.dockStrip === dockStrip) {
          state.dockStrip = null;
        }
        state.portals = {
          ...state.portals,
          alertsDockBody:
            state.portals.alertsDockBody === dockStrip.bodyEl ? null : state.portals.alertsDockBody,
          trajectorySlot: null,
          wakeupSlot: null,
          topbarMenuHost: null,
        };
        emitPortals(state);
        if (state.sidebarCtl === ctx.sidebar) {
          state.sidebarCtl = null;
        }
      };
    },
  });

  registerWidgetAttachment({
    id: TALARIA_ATTACHMENT_IDS.indicatorsDialog,
    mount: (ctx) => {
      const state = getOrCreateHostState(ctx.host);
      state.lastCtx = ctx;
      const controller = ensureIndicatorsDialog(state, ctx);
      return () => {
        if (state.indicatorsDialog === controller) {
          state.indicatorsDialog = null;
        }
        controller.destroy();
      };
    },
  });

  registerLegendAction({
    id: TALARIA_ACTION_IDS.legendCreateAlert,
    icon: "talaria-bell",
    tooltip: MSG_ACTION_LEGEND_CREATE_ALERT,
    order: 10,
    when: (indicator) => {
      if (indicator.source !== undefined) return false;
      const resolved = findLegendIndicatorContext(indicator);
      if (!resolved) return false;
      if (resolved.state.snapshot.inSnapshotReplay) return false;
      return (
        resolveLegendIndicatorAlertPrefill(
          resolved.handle,
          resolved.state.snapshot.plugins,
          resolved.state.snapshot.locale,
        ) !== null
      );
    },
    run: (ctx, indicator) => {
      const resolved = findLegendIndicatorContext(indicator, ctx);
      const state = resolved?.state ?? getOrCreateHostState(ctx.host);
      const isZh = state.snapshot.locale === "zh-CN";
      if (state.snapshot.inSnapshotReplay) {
        ctx.toast(
          isZh
            ? "快照回放只读模式下不可创建指标预警"
            : "Cannot create indicator alerts during read-only snapshot replay",
          "info",
        );
        return;
      }
      const handle =
        resolved?.handle ??
        (typeof ctx.chart?.indicators === "function"
          ? ctx.chart.indicators().find((h) => h.id === indicator.id)
          : undefined);
      if (!handle) return;
      const prefill = resolveLegendIndicatorAlertPrefill(
        handle,
        state.snapshot.plugins,
        state.snapshot.locale,
      );
      if (!prefill) {
        ctx.toast(
          isZh
            ? "该指标不支持后台系列预警"
            : "This indicator does not support background series alerts",
          "info",
        );
        return;
      }
      if (!state.callbacks.onCreateIndicatorAlert) {
        ctx.toast(
          isZh ? "当前上下文不支持创建预警" : "Alert creation unavailable in this view",
          "error",
        );
        return;
      }
      state.callbacks.onCreateIndicatorAlert(prefill);
    },
  });

  chromeRegistered = true;
}

export function bindTalariaWorkspaceChrome(
  host: HTMLElement,
  snapshot: TalariaChromeSnapshot,
  callbacks: TalariaChromeCallbacks,
): () => void {
  ensureTalariaWorkspaceChromeRegistered();
  const state = getOrCreateHostState(host);
  activeHostStates.add(state);
  state.snapshot = snapshot;
  state.callbacks = callbacks;
  syncSidebarBadge(state);
  ensureTopbarSlots(state);
  syncDockStripUI(state);
  syncAllTopbarControls(state);
  syncBottombarRangeTooltips(state);
  emitPortals(state);
  emitAlertsDockState(state);
  state.callbacks.onFullscreenChange?.(Boolean(state.lastCtx?.fullscreen?.isOn?.()));

  return () => {
    activeHostStates.delete(state);
    state.priceAlertDialog?.destroy();
    state.priceAlertDialog = null;
    state.indicatorsDialog?.destroy();
    state.indicatorsDialog = null;
    state.callbacks = {};
  };
}

export function updateTalariaWorkspaceChrome(
  host: HTMLElement,
  snapshot: TalariaChromeSnapshot,
): void {
  const state = hostStateMap.get(host);
  if (!state) return;
  state.snapshot = snapshot;
  syncSidebarBadge(state);
  ensureTopbarSlots(state);
  syncDockStripUI(state);
  syncAllTopbarControls(state);
  syncBottombarRangeTooltips(state);
  state.indicatorsDialog?.refresh();
}

export function notifyTalariaAlertTrigger(host: HTMLElement, delta = 1): void {
  const state = hostStateMap.get(host);
  if (!state) return;
  if (!state.alertsDockOpen) {
    state.alertsDockHighlighted = true;
    state.alertsDockUnreadCount += Math.max(1, delta);
    syncDockStripUI(state);
    emitAlertsDockState(state);
  }
}

export function setTalariaAlertsDockOpen(
  host: HTMLElement,
  open: boolean,
  section?: AlertsDockSection,
): void {
  const state = hostStateMap.get(host);
  if (!state) return;
  state.alertsDockOpen = open;
  if (section) {
    state.alertsDockSection = section;
  }
  if (open) {
    state.alertsDockHighlighted = false;
    state.alertsDockUnreadCount = 0;
  } else if (state.alertsDockCovered) {
    state.alertsDockCovered = false;
    state.dockStrip?.dockedStrip.cover(false);
  }
  syncDockStripUI(state);
  emitAlertsDockState(state);
}

export function openTalariaSidePanel(
  host: HTMLElement,
  panelId: string,
  open = true,
): boolean {
  const state = hostStateMap.get(host);
  if (!state?.lastCtx?.togglePanel) return false;
  state.lastCtx.togglePanel(panelId, open);
  return true;
}

export function setTalariaChartFullscreen(host: HTMLElement, on: boolean): boolean {
  const state = hostStateMap.get(host);
  if (!state?.lastCtx?.fullscreen?.set) return false;
  state.lastCtx.fullscreen.set(on);
  return true;
}

export function getTalariaWidgetContext(host: HTMLElement): WidgetContext | null {
  return hostStateMap.get(host)?.lastCtx ?? null;
}

export function getTalariaAlertsDockState(host: HTMLElement): TalariaAlertsDockState {
  const state = hostStateMap.get(host);
  if (!state) {
    return {
      open: false,
      section: "all",
      highlighted: false,
      unreadCount: 0,
      covered: false,
    };
  }
  return {
    open: state.alertsDockOpen,
    section: state.alertsDockSection,
    highlighted: state.alertsDockHighlighted,
    unreadCount: state.alertsDockUnreadCount,
    covered: state.alertsDockCovered,
  };
}

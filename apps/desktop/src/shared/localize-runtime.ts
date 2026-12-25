import type { AnalysisMode, SystemTradingMode } from "@talaria/types";
import type { DesktopLocale } from "./bridge.js";

export interface AlertTriggerLocalizeHelpers {
  readonly localizePluginName?: (pluginId: string) => string;
  readonly localizeSignalLabel?: (signalName: string) => string;
}

const SYSTEM_TRADING_MODE_LABELS: Readonly<
  Record<SystemTradingMode, { readonly zh: string; readonly en: string }>
> = {
  ANALYSIS_ONLY: { zh: "仅分析", en: "Analysis Only" },
  ACTIVE: { zh: "运行中", en: "Active" },
  REDUCING: { zh: "只减仓", en: "Reducing Only" },
  LATCHED_STOP: { zh: "单向停机", en: "Latched Stop" },
};

export function localizeSystemTradingMode(
  mode: SystemTradingMode,
  locale: DesktopLocale,
): string {
  const entry = SYSTEM_TRADING_MODE_LABELS[mode];
  if (!entry) return mode;
  return locale === "zh-CN" ? entry.zh : entry.en;
}

export function localizeAnalysisMode(
  mode: AnalysisMode,
  locale: DesktopLocale,
): string {
  if (locale === "zh-CN") {
    return mode === "BACKTEST" ? "回测" : "实盘";
  }
  return mode === "BACKTEST" ? "Backtest" : "Live";
}

const OVERLAY_KIND_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  key_level: { zh: "关键价位", en: "Key Level" },
  zone: { zh: "区间", en: "Zone" },
  confluence_band: { zh: "共振带", en: "Confluence Band" },
  trendline: { zh: "趋势线", en: "Trendline" },
  channel: { zh: "通道", en: "Channel" },
  annotation: { zh: "标注", en: "Annotation" },
  drawing: { zh: "画线", en: "Drawing" },
};

export function localizeOverlayKind(kind: string, locale: DesktopLocale): string {
  const entry = OVERLAY_KIND_LABELS[kind];
  if (!entry) return kind;
  return locale === "zh-CN" ? entry.zh : entry.en;
}

export function formatSubAccountModeLabel(mode: string, locale: DesktopLocale): string {
  const isZh = locale === "zh-CN";
  const modeLower = mode.toLowerCase();
  if (modeLower === "paper") return isZh ? "模拟" : "Paper";
  if (modeLower === "live") return isZh ? "实盘" : "Live";
  if (modeLower === "backtest") return isZh ? "回测" : "Backtest";
  return mode;
}

export function localizeSubAccountDisplayName(
  displayName: string,
  locale: DesktopLocale,
): string {
  return locale === "zh-CN" && displayName === "Paper Default"
    ? "默认模拟账户"
    : displayName;
}

export function formatSubAccountOptionLabel(
  sa: { readonly displayName: string; readonly mode: string },
  locale: DesktopLocale,
): string {
  const displayName = localizeSubAccountDisplayName(sa.displayName, locale);
  const modeLabel = formatSubAccountModeLabel(sa.mode, locale);
  return `${displayName} (${modeLabel})`;
}

const PRICE_FIELD_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  open: { zh: "开盘价", en: "Open" },
  high: { zh: "最高价", en: "High" },
  low: { zh: "最低价", en: "Low" },
  close: { zh: "收盘价", en: "Close" },
  volume: { zh: "成交量", en: "Volume" },
};

const INDICATOR_OP_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  cross_above: { zh: "上穿", en: "crosses above" },
  cross_below: { zh: "下穿", en: "crosses below" },
  gt: { zh: "大于", en: ">" },
  gte: { zh: "大于等于", en: ">=" },
  lt: { zh: "小于", en: "<" },
  lte: { zh: "小于等于", en: "<=" },
};

const SIGNAL_DIR_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  bullish: { zh: "看涨", en: "bullish" },
  bearish: { zh: "看跌", en: "bearish" },
  neutral: { zh: "中性", en: "neutral" },
};

function localizeAlertOperand(
  raw: string,
  locale: DesktopLocale,
  helpers?: AlertTriggerLocalizeHelpers,
): string {
  const trimmed = raw.trim();
  const priceMatch = /^price\.(open|high|low|close|volume)$/.exec(trimmed);
  if (priceMatch) {
    const entry = PRICE_FIELD_LABELS[priceMatch[1]!];
    if (entry) return locale === "zh-CN" ? entry.zh : entry.en;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  // Format: <pluginId>.<seriesKey> (pluginId itself may contain dots, e.g. classic.rsi.rsi)
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot > 0) {
    const pluginId = trimmed.slice(0, lastDot);
    const seriesKey = trimmed.slice(lastDot + 1);
    const pluginLabel = helpers?.localizePluginName?.(pluginId) ?? pluginId;
    if (pluginLabel !== pluginId) {
      return `${pluginLabel}.${seriesKey}`;
    }
  }
  return trimmed;
}

export function localizeAlertTriggerMessage(
  message: string,
  locale: DesktopLocale,
  helpers?: AlertTriggerLocalizeHelpers,
): string {
  const isZh = locale === "zh-CN";

  const indicatorMatch =
    /^Indicator condition triggered:\s*(.+?)\s+(cross_above|cross_below|gte|lte|gt|lt)\s+(.+?)\s*\(lhs=([^,]+),\s*rhs=([^)]+)\)$/.exec(
      message,
    );
  if (indicatorMatch) {
    const lhs = localizeAlertOperand(indicatorMatch[1]!, locale, helpers);
    const opEntry = INDICATOR_OP_LABELS[indicatorMatch[2]!];
    const op = opEntry ? (isZh ? opEntry.zh : opEntry.en) : indicatorMatch[2]!;
    const rhs = localizeAlertOperand(indicatorMatch[3]!, locale, helpers);
    const lhsVal = indicatorMatch[4]!.trim();
    const rhsVal = indicatorMatch[5]!.trim();
    return isZh
      ? `指标条件触发：${lhs} ${op} ${rhs}（左值=${lhsVal}，右值=${rhsVal}）`
      : `Indicator condition triggered: ${lhs} ${op} ${rhs} (LHS=${lhsVal}, RHS=${rhsVal})`;
  }

  const crossMatch =
    /^Price crossed (above|below) ([^\s]+)\s*\((close=([^)]+)|high=([^,]+),\s*close=([^)]+)|low=([^,]+),\s*close=([^)]+))\)$/.exec(
      message,
    );
  if (crossMatch) {
    const dir = crossMatch[1]!;
    const threshold = crossMatch[2]!;
    if (!isZh) {
      return message;
    }
    const actionZh = dir === "above" ? "上穿" : "下破";
    if (crossMatch[4] !== undefined) {
      return `价格${actionZh} ${threshold}（收盘=${crossMatch[4].trim()}）`;
    }
    if (crossMatch[5] !== undefined && crossMatch[6] !== undefined) {
      return `价格${actionZh} ${threshold}（最高=${crossMatch[5].trim()}，收盘=${crossMatch[6].trim()}）`;
    }
    if (crossMatch[7] !== undefined && crossMatch[8] !== undefined) {
      return `价格${actionZh} ${threshold}（最低=${crossMatch[7].trim()}，收盘=${crossMatch[8].trim()}）`;
    }
  }

  const overlayMatch = /^Price touched overlay '(.+)'$/.exec(message);
  if (overlayMatch) {
    const title = localizePluginOverlayTitle(overlayMatch[1]!, locale);
    return isZh ? `价格触及图表标记「${title}」` : message;
  }

  const pluginMatch = /^Plugin ([^\s]+) emitted ([^\s]+) \((bullish|bearish|neutral)\)$/.exec(
    message,
  );
  if (pluginMatch) {
    const pluginId = pluginMatch[1]!;
    const signalName = pluginMatch[2]!;
    const dir = pluginMatch[3]!;
    const pluginLabel = helpers?.localizePluginName?.(pluginId) ?? pluginId;
    const signalLabel = helpers?.localizeSignalLabel?.(signalName) ?? signalName;
    const dirLabel = SIGNAL_DIR_LABELS[dir]
      ? isZh
        ? SIGNAL_DIR_LABELS[dir]!.zh
        : SIGNAL_DIR_LABELS[dir]!.en
      : dir;
    return isZh
      ? `插件 ${pluginLabel} 发出信号 ${signalLabel}（${dirLabel}）`
      : `Plugin ${pluginLabel} emitted ${signalLabel} (${dirLabel})`;
  }

  return message;
}

const EXECUTION_ROUND_EVENT_ZH: Readonly<Record<string, string>> = {
  FILLED: "已成交",
  REDUCED: "已减仓",
  CLOSED: "已平仓",
  LIQUIDATED: "已强平",
  CANCELLED: "已撤单",
};

const EXECUTION_ROUND_EVENT_EN: Readonly<Record<string, string>> = {
  FILLED: "Filled",
  REDUCED: "Reduced",
  CLOSED: "Closed",
  LIQUIDATED: "Liquidated",
  CANCELLED: "Cancelled",
};

export function localizeWakeupMessage(
  text: string,
  locale: DesktopLocale,
  helpers?: AlertTriggerLocalizeHelpers,
): string {
  const alertLocalized = localizeAlertTriggerMessage(text, locale, helpers);
  if (alertLocalized !== text) {
    return alertLocalized;
  }
  const isZh = locale === "zh-CN";

  const roundLabelMatch =
    /^\[EXECUTION_ROUND_(FILLED|REDUCED|CLOSED|LIQUIDATED|CANCELLED)\]\s+([^\s]+)\s+\((long|short)\)$/.exec(
      text,
    );
  if (roundLabelMatch) {
    const eventKey = roundLabelMatch[1]!;
    const inst = roundLabelMatch[2]!;
    const dir = roundLabelMatch[3]!;
    if (isZh) {
      return `[仓位回合${EXECUTION_ROUND_EVENT_ZH[eventKey] ?? eventKey}] ${inst}（${dir === "long" ? "做多" : "做空"}）`;
    }
    return `[Execution Round ${EXECUTION_ROUND_EVENT_EN[eventKey] ?? eventKey}] ${inst} (${dir === "long" ? "Long" : "Short"})`;
  }

  const modeLabelMatch = /^\[SYSTEM_MODE_([A-Z_]+)\]\s+([A-Z_]+)\s*->\s*([A-Z_]+)$/.exec(text);
  if (modeLabelMatch) {
    const prev = localizeSystemTradingMode(modeLabelMatch[2] as SystemTradingMode, locale);
    const next = localizeSystemTradingMode(modeLabelMatch[3] as SystemTradingMode, locale);
    return isZh ? `[交易模式切换] ${prev} → ${next}` : `[System Mode] ${prev} -> ${next}`;
  }

  const modeNoteMatch =
    /^\[SYSTEM_MODE_[A-Z_]+\]\s+Trading mode transitioned ([A-Z_]+)\s*->\s*([A-Z_]+) by ([^:]+):\s*(.*)$/.exec(
      text,
    );
  if (modeNoteMatch) {
    const prev = localizeSystemTradingMode(modeNoteMatch[1] as SystemTradingMode, locale);
    const next = localizeSystemTradingMode(modeNoteMatch[2] as SystemTradingMode, locale);
    const actor = modeNoteMatch[3]!.trim();
    const reason = localizeAuditReason(modeNoteMatch[4]!.trim(), locale);
    return isZh
      ? `[交易模式切换] ${actor} 将交易模式从 ${prev} 切换至 ${next}：${reason}`
      : `[System Mode] ${actor} transitioned ${prev} -> ${next}: ${reason}`;
  }

  const batchMatch =
    /^(.+?)\s+matched\s+(\d+)\s+instruments\s+\(([^)]+)\)(?:\s+\((\d+)\s+suppressed\))?$/.exec(
      text,
    );
  if (batchMatch) {
    const ruleName = batchMatch[1]!;
    const count = batchMatch[2]!;
    const symbols = batchMatch[3]!;
    const suppressed = batchMatch[4];
    if (isZh) {
      const zhSymbols = symbols.replace(/\s+\+(\d+)\s+more$/, " 等另 $1 个");
      const supText = suppressed ? `（已抑制 ${suppressed} 次）` : "";
      return `${ruleName}：批量命中 ${count} 个标的（${zhSymbols}）${supText}`;
    }
    return text;
  }

  const singlePrefixedMatch =
    /^([A-Z0-9_-]+:[A-Z0-9._-]+):\s+(.+?)(?:\s+\((\d+)\s+suppressed\))?$/.exec(text);
  if (singlePrefixedMatch) {
    const inst = singlePrefixedMatch[1]!;
    const inner = singlePrefixedMatch[2]!;
    const suppressed = singlePrefixedMatch[3];
    const localizedInner = localizeAlertTriggerMessage(inner, locale, helpers);
    if (localizedInner !== inner || suppressed !== undefined) {
      if (isZh) {
        const supText = suppressed ? `（已抑制 ${suppressed} 次）` : "";
        return `${inst}：${localizedInner}${supText}`;
      }
      return text;
    }
  }

  return text;
}

export function localizeDownloadStep(step: string, locale: DesktopLocale): string {
  if (locale !== "zh-CN") return step;
  if (step === "Queued") return "排队中";
  if (step === "Completed") return "已完成";
  if (step === "Paused by user") return "用户已暂停";
  if (step === "Resumed in queue") return "已重新排队";
  if (step === "Cancelled by user") return "用户已取消";
  if (step === "Failed") return "失败";
  if (step === "Interrupted on shutdown") return "关闭时中断";

  const startingMatch = /^Starting \((\d+) steps?\)$/.exec(step);
  if (startingMatch) {
    return `正在启动（共 ${startingMatch[1]} 步）`;
  }
  const barsMatch = /^Bars ([^\s]+) \(([^)]+)\)$/.exec(step);
  if (barsMatch) {
    return `K 线 ${barsMatch[1]}（${barsMatch[2]}）`;
  }
  const derivMatch = /^Derivatives ([^\s]+) \(([^)]+)\)$/.exec(step);
  if (derivMatch) {
    return `衍生品 ${derivMatch[1]}（${derivMatch[2]}）`;
  }
  return step;
}

const HEALTH_RESOLUTION_REASONS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  process_restarted: { zh: "进程已重启", en: "Process restarted" },
  resolved: { zh: "已恢复", en: "Resolved" },
  component_healthy: { zh: "组件已恢复正常", en: "Component healthy" },
  underlying_streams_recovered: { zh: "底层行情流已恢复", en: "Underlying streams recovered" },
  stable_window_elapsed: { zh: "稳定观察窗口已过", en: "Stable window elapsed" },
  venue_connectivity_restored: { zh: "交易所连通性已恢复", en: "Venue connectivity restored" },
  escalated_to_storm: { zh: "已升级为重连风暴告警", en: "Escalated to reconnect storm" },
  stream_live: { zh: "行情流已恢复实时", en: "Stream back live" },
  flush_cleared_backlog: { zh: "刷盘已清空积压", en: "Flush cleared backlog" },
  flush_succeeded: { zh: "刷盘成功", en: "Flush succeeded" },
  consecutive_clean_bars: { zh: "连续收到正常 K 线", en: "Consecutive clean bars" },
  consecutive_valid_bars: { zh: "连续收到有效 K 线", en: "Consecutive valid bars" },
  consecutive_valid_timestamps: { zh: "连续收到有效时间戳", en: "Consecutive valid timestamps" },
  weight_below_threshold: { zh: "请求权重已降至阈值以下", en: "Weight below threshold" },
  clean_response: { zh: "接口响应恢复正常", en: "Clean response" },
  plugin_removed: { zh: "插件已移除", en: "Plugin removed" },
  plugin_disabled: { zh: "插件已停用", en: "Plugin disabled" },
  plugin_compute_succeeded: { zh: "插件计算已恢复成功", en: "Plugin compute succeeded" },
  webhook_delivered: { zh: "回调投递成功", en: "Webhook delivered" },
  webhook_healthy: { zh: "回调通道恢复正常", en: "Webhook healthy" },
  receiver_disabled: { zh: "接收端已停用", en: "Receiver disabled" },
  receiver_deleted: { zh: "接收端已删除", en: "Receiver deleted" },
  demo_fault_recovered: { zh: "演示故障已恢复", en: "Demo fault recovered" },
};

export function localizeHealthResolutionReason(
  reason: string,
  locale: DesktopLocale,
): string {
  const entry = HEALTH_RESOLUTION_REASONS[reason];
  if (!entry) return reason;
  return locale === "zh-CN" ? entry.zh : entry.en;
}

export function localizeHealthAnomalyMessage(
  _code: string,
  message: string,
  locale: DesktopLocale,
): string {
  if (locale !== "zh-CN") return message;

  const venueConnMatch =
    /^Venue '([^']+)' has (\d+) concurrent connectivity failures$/.exec(message);
  if (venueConnMatch) {
    return `交易所 ${venueConnMatch[1]} 出现 ${venueConnMatch[2]} 项并发连通性故障`;
  }
  const pluginErrMatch = /^Plugin '([^']+)' failed during ([^:]+):\s*(.*)$/.exec(message);
  if (pluginErrMatch) {
    return `插件 ${pluginErrMatch[1]} 在 ${pluginErrMatch[2]} 阶段计算失败：${pluginErrMatch[3]}`;
  }
  const webhookFailMatch =
    /^Webhook delivery failed (\d+) consecutive times to ([^:]+):\s*(.*)$/.exec(message);
  if (webhookFailMatch) {
    return `回调地址 ${webhookFailMatch[2]} 已连续 ${webhookFailMatch[1]} 次投递失败：${webhookFailMatch[3]}`;
  }
  const webhookOkMatch = /^Webhook delivered \((\d+)\) to (.+)$/.exec(message);
  if (webhookOkMatch) {
    return `回调已成功投递至 ${webhookOkMatch[2]}（HTTP ${webhookOkMatch[1]}）`;
  }
  const streamStoppedMatch = /^Realtime stream stopped after (\d+) retries:\s*(.*)$/.exec(message);
  if (streamStoppedMatch) {
    return `实时行情流在重试 ${streamStoppedMatch[1]} 次后已停止：${streamStoppedMatch[2]}`;
  }
  const demoStalledMatch = /^Demo fault:\s*bar stream (.+) stalled$/.exec(message);
  if (demoStalledMatch) {
    return `演示故障：K 线流 ${demoStalledMatch[1]} 已停滞`;
  }
  const demoWeightMatch = /^Demo fault:\s*(.+) REST weight reached (\d+%)$/.exec(message);
  if (demoWeightMatch) {
    return `演示故障：${demoWeightMatch[1]} REST 请求权重已达 ${demoWeightMatch[2]}`;
  }
  const demoOfflineMatch = /^Demo fault:\s*(.+) offline$/.exec(message);
  if (demoOfflineMatch) {
    return `演示故障：${demoOfflineMatch[1]} 已离线`;
  }
  const demoInvalidMatch = /^Demo fault:\s*rejected invalid OHLC bar (.+)$/.exec(message);
  if (demoInvalidMatch) {
    return `演示故障：已拦截异常 K 线数据 ${demoInvalidMatch[1]}`;
  }
  const derivPollFailMatch = /^(Binance|OKX) derivative REST poll failed:\s*(.*)$/.exec(message);
  if (derivPollFailMatch) {
    return `${derivPollFailMatch[1]} 衍生品 REST 轮询失败：${derivPollFailMatch[2]}`;
  }
  const degradedRecvMatch = /^Degraded notification receiver\(s\):\s*(.+)$/.exec(message);
  if (degradedRecvMatch) {
    return `通知接收端降级：${degradedRecvMatch[1]}`;
  }
  if (message.startsWith("Hydrated rate-limit cooldown")) {
    return message.replace("Hydrated rate-limit cooldown", "已恢复限流冷却状态");
  }
  const httpBlockedMatch = /^HTTP (\d+) access blocked/.exec(message);
  if (httpBlockedMatch) {
    return `HTTP ${httpBlockedMatch[1]} 访问被限制`;
  }
  return message;
}

const SEVERITY_ZH: Readonly<Record<string, string>> = {
  INFO: "提示",
  WARN: "警告",
  ERROR: "错误",
  CRITICAL: "严重",
};

export function localizeHealthSummaryNotice(
  notice: string,
  locale: DesktopLocale,
): string {
  if (locale !== "zh-CN") return notice;
  const match = /^\[([A-Z]+)\]\s+([A-Z0-9_]+):\s*(.+?)(?:\s+\(\+(\d+)\s+more\))?$/.exec(notice);
  if (!match) {
    return localizeHealthAnomalyMessage("", notice, locale);
  }
  const sev = SEVERITY_ZH[match[1]!] ?? match[1]!;
  const code = match[2]!;
  const msg = localizeHealthAnomalyMessage(code, match[3]!, locale);
  const more = match[4] ? `（另有 ${match[4]} 项）` : "";
  return `[${sev}] ${code}：${msg}${more}`;
}

const AUDIT_ACTION_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  "snapshot.read": { zh: "读取快照", en: "Read Snapshot" },
  "core.read": { zh: "读取核心数据", en: "Read Core Data" },
  "execution.read": { zh: "读取交易账户", en: "Read Execution Account" },
  "overlay.write": { zh: "写入图表标记", en: "Write Overlay" },
  "watchlist.write": { zh: "更新观察清单", en: "Update Watchlist" },
  "download.write": { zh: "管理数据下载", en: "Manage Downloads" },
  "catalog.write": { zh: "更新标的目录", en: "Update Catalog" },
  "draft.submit": { zh: "提交提议草案", en: "Submit Draft" },
  "draft.review": { zh: "审批提议草案", en: "Review Draft" },
  "trade_plan.approve": { zh: "批准交易计划", en: "Approve Trade Plan" },
  "paper_agent.execute": { zh: "模拟盘自主执行", en: "Autonomous Paper Execute" },
  "paper_agent.intervene": { zh: "模拟盘自主干预", en: "Autonomous Paper Intervene" },
  "execution.intervene": { zh: "仓位干预", en: "Execution Intervention" },
  "execution.mode.set": { zh: "切换交易模式", en: "Set Trading Mode" },
  "execution.account.write": { zh: "修改子账户配置", en: "Update Sub-account" },
  "execution.reconcile": { zh: "交易所对账", en: "Reconcile Venue" },
  "research.scan": { zh: "运行条件扫描", en: "Run Research Scan" },
  "research.backtest": { zh: "运行历史回测", en: "Run Backtest" },
  "stop.latch": { zh: "触发单向停机", en: "Trigger Latching Stop" },
  "stop.release": { zh: "解除单向停机", en: "Release Latching Stop" },
  "http.auth": { zh: "接口鉴权", en: "HTTP Auth" },
  "http.route": { zh: "接口路由", en: "HTTP Route" },
  "http.validation": { zh: "参数校验", en: "Input Validation" },
  "mcp.connect": { zh: "MCP 连接", en: "MCP Connect" },
  "mcp.session": { zh: "MCP 会话", en: "MCP Session" },
  "execution.disabled": { zh: "执行模块未启用", en: "Execution Disabled" },
};

export function localizeAuditAction(action: string, locale: DesktopLocale): string {
  const entry = AUDIT_ACTION_LABELS[action];
  if (!entry) return action;
  return locale === "zh-CN" ? entry.zh : entry.en;
}

export function localizeAuditReason(reason: string, locale: DesktopLocale): string {
  if (locale !== "zh-CN") return reason;
  if (reason === "Human released latching stop") return "人工解除单向停机";
  if (reason === "Header manual latching stop") return "顶部栏人工触发单向停机";
  if (reason === "Manual workbench stop") return "工作台人工触发单向停止";
  if (reason === "Missing or invalid bearer token") return "缺少或无效的访问令牌";
  if (reason === "Current system mode (no transition history)") {
    return "当前系统模式（无历史切换记录）";
  }
  const wbModeMatch = /^Workbench mode -> ([A-Z_]+)$/.exec(reason);
  if (wbModeMatch) {
    return `工作台切换交易模式为 ${localizeSystemTradingMode(wbModeMatch[1] as SystemTradingMode, locale)}`;
  }
  const routeNotFoundMatch = /^Route not found:\s*(.+)$/.exec(reason);
  if (routeNotFoundMatch) {
    return `未找到接口路由：${routeNotFoundMatch[1]}`;
  }
  const screenedMatch = /^Screened (\d+) instrument\(s\)(.*)$/.exec(reason);
  if (screenedMatch) {
    return `已筛选 ${screenedMatch[1]} 个标的${screenedMatch[2]}`;
  }
  return reason;
}

const COMPLIANCE_STATUS_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  COMPLIANT: { zh: "守规", en: "Compliant" },
  VIOLATION_WIDENED_STOP: { zh: "违规放宽止损", en: "Widened Stop Violation" },
  VIOLATION_REMOVED_STOP: { zh: "违规移除止损", en: "Removed Stop Violation" },
  VIOLATION_EARLY_BREAKEVEN: { zh: "违规过早保本", en: "Early Breakeven Violation" },
  VIOLATION_MANUAL_OVERRIDE: { zh: "人工越权干预", en: "Manual Override Violation" },
  VIOLATION_UNPLANNED_ENTRY: { zh: "计划外开仓", en: "Unplanned Entry Violation" },
  VIOLATION_EXCEEDED_RISK: { zh: "超额风险敞口", en: "Exceeded Risk Violation" },
};

export function localizeInterventionSummary(
  summary: string,
  locale: DesktopLocale,
): string {
  if (summary === "Executed per plan") {
    return locale === "zh-CN" ? "按计划执行" : "Executed per plan";
  }
  const match = /^Compliance variance:\s*([A-Z_]+)$/.exec(summary);
  if (match) {
    const code = match[1]!;
    const entry = COMPLIANCE_STATUS_LABELS[code];
    const label = entry ? (locale === "zh-CN" ? entry.zh : entry.en) : code;
    return locale === "zh-CN" ? `合规偏差：${label}` : `Compliance variance: ${label}`;
  }
  return summary;
}

const COVERAGE_WARNING_CODE_LABELS: Readonly<
  Record<string, { readonly zh: string; readonly en: string }>
> = {
  UNARCHIVED_INSTRUMENT: { zh: "未归档标的", en: "Unarchived Instrument" },
  NO_LOCAL_BARS: { zh: "无本地 K 线", en: "No Local Bars" },
  PARTIAL_BAR_COVERAGE: { zh: "K 线覆盖不全", en: "Partial Bar Coverage" },
  VENUE_BAR_HISTORY_BOUND: { zh: "交易所 K 线历史边界", en: "Venue Bar History Bound" },
  VENUE_DERIVATIVE_UNAVAILABLE: { zh: "交易所不支持该衍生品", en: "Derivative Unavailable" },
  VENUE_DERIVATIVE_HISTORY_BOUND: { zh: "交易所衍生品历史边界", en: "Derivative History Bound" },
  VENUE_DERIVATIVE_LOOKBACK_BOUND: { zh: "交易所回溯窗口限制", en: "Derivative Lookback Bound" },
  MISSING_LOCAL_DERIVATIVE: { zh: "缺少本地衍生品数据", en: "Missing Local Derivative" },
  PARTIAL_DERIVATIVE_COVERAGE: { zh: "衍生品覆盖不全", en: "Partial Derivative Coverage" },
};

export function localizeCoverageWarning(
  warning: { readonly code: string; readonly dataKind?: string; readonly message: string },
  locale: DesktopLocale,
): { readonly codeLabel: string; readonly dataKindLabel?: string; readonly message: string } {
  const isZh = locale === "zh-CN";
  const codeEntry = COVERAGE_WARNING_CODE_LABELS[warning.code];
  const codeLabel = codeEntry ? (isZh ? codeEntry.zh : codeEntry.en) : warning.code;
  let dataKindLabel: string | undefined;
  if (warning.dataKind) {
    dataKindLabel =
      warning.dataKind === "bars"
        ? isZh
          ? "K 线"
          : "Bars"
        : warning.dataKind === "derivatives"
          ? isZh
            ? "衍生品"
            : "Derivatives"
          : warning.dataKind;
  }
  return {
    codeLabel,
    ...(dataKindLabel !== undefined ? { dataKindLabel } : {}),
    message: warning.message,
  };
}

export function localizeReconciliationDiscrepancyMessage(
  discrepancy: { readonly kind: string; readonly message: string },
  locale: DesktopLocale,
): string {
  if (locale !== "zh-CN") return discrepancy.message;
  const msg = discrepancy.message;
  const pendingMatch = /^Local pending order ([^\s]+) absent on venue$/.exec(msg);
  if (pendingMatch) {
    return `本地挂单 ${pendingMatch[1]} 在交易所不存在`;
  }
  const unknownPosMatch =
    /^Venue holds unknown ([^\s]+) position qty=([^\s]+) on ([^\s]+)$/.exec(msg);
  if (unknownPosMatch) {
    const dirZh =
      unknownPosMatch[1]!.toLowerCase() === "long"
        ? "多头"
        : unknownPosMatch[1]!.toLowerCase() === "short"
          ? "空头"
          : unknownPosMatch[1]!;
    return `交易所持有未知${dirZh}仓位：${unknownPosMatch[3]}，数量=${unknownPosMatch[2]}`;
  }
  const abortMatch = /^Fail-closed reconciliation aborted:\s*(.*)$/.exec(msg);
  if (abortMatch) {
    return `异常即锁停对账中止：${abortMatch[1]}`;
  }
  return msg;
}

export function localizeAgentReplayOutcomeDetail(
  detail: string,
  locale: DesktopLocale,
): string {
  if (locale !== "zh-CN") return detail;
  if (detail.startsWith("HOLD:")) {
    return `观望：${detail.slice(5).trim()}`;
  }
  if (detail === "OPEN_PLAN requires direction (long/short)") {
    return "开仓计划必须指定方向（做多/做空）";
  }
  if (detail === "No open position to close") {
    return "当前无持仓可平";
  }
  if (detail === "Cancelled unfilled pending entry round") {
    return "已撤销未成交的挂单入场回合";
  }
  const queuedMatch = /^Queued (LONG|SHORT) ([^\s]+) \(SL=([^)]+)\) eligible after (\d+)ms$/.exec(
    detail,
  );
  if (queuedMatch) {
    const dirZh = queuedMatch[1] === "LONG" ? "做多" : "做空";
    return `已排队${dirZh} ${queuedMatch[2]}（止损=${queuedMatch[3]}），${queuedMatch[4]} 毫秒后可成交`;
  }
  const noOpenMatch = /^No open filled position for (.+)$/.exec(detail);
  if (noOpenMatch) {
    return `${noOpenMatch[1]} 当前无已成交持仓`;
  }
  if (detail.includes("violates monotonic reduction")) {
    return `收紧止损违反单调降险约束：${detail}`;
  }
  if (detail.startsWith("Scheduled stop tighten / breakeven")) {
    return detail.replace("Scheduled stop tighten / breakeven", "已安排止损收紧/保本");
  }
  if (detail.startsWith("Queued reduce/close")) {
    return detail.replace("Queued reduce/close", "已排队减仓/平仓");
  }
  return detail;
}

export function localizeAgentReplayRationale(
  rationale: string,
  locale: DesktopLocale,
): string {
  if (locale !== "zh-CN") return rationale;
  if (rationale.startsWith("Stochastic agent locks breakeven")) {
    return rationale.replace("Stochastic agent locks breakeven", "随机智能体锁定保本");
  }
  if (rationale.startsWith("Counter-momentum exit signal")) {
    return rationale.replace("Counter-momentum exit signal", "出现反向动量离场信号");
  }
  if (rationale.startsWith("Trailing profit lock")) {
    return rationale.replace("Trailing profit lock", "移动止盈锁定利润");
  }
  if (rationale.startsWith("No edge")) {
    return rationale.replace("No edge", "暂无优势信号");
  }
  if (rationale.startsWith("LLM fallback HOLD:")) {
    return `大模型回退观望：${rationale.slice("LLM fallback HOLD:".length).trim()}`;
  }
  const llmHttpMatch = /^LLM HTTP (\d+) fallback HOLD$/.exec(rationale);
  if (llmHttpMatch) {
    return `大模型接口返回 HTTP ${llmHttpMatch[1]}，回退观望`;
  }
  if (/^LLM empty .+ fallback HOLD$/.test(rationale)) {
    return "大模型返回空内容或格式异常，回退观望";
  }
  return rationale;
}

const BOS_FOLLOW_STATES: Readonly<Record<string, string>> = {
  Advance: "推进",
  Hold: "守位",
  "At level": "触线",
  Inside: "收回",
  Reclaim: "重返",
};

export function localizePluginOverlayTitle(
  title: string,
  locale: DesktopLocale,
): string {
  if (locale !== "zh-CN") return title;

  const follow = /^([123]) (Advance|Hold|At level|Inside|Reclaim)$/.exec(title);
  if (follow) return `${follow[1]} ${BOS_FOLLOW_STATES[follow[2]!]}`;

  const details = /^((?:Bullish|Bearish) BOS \([^)]+\)) · ([123] [^·]+) · boundary (\S+) · body (\S+) · progress (\S+) · retest (\S+) ticks$/.exec(title);
  if (details) {
    const level = localizePluginOverlayTitle(details[1]!, locale);
    const state = localizePluginOverlayTitle(details[2]!, locale);
    return `${level} · ${state} · 距突破位 ${details[3]} · 实体 ${details[4]} · 较前收 ${details[5]} · 极值距突破位 ${details[6]} 跳`;
  }

  let m = /^Swing (High|Low) \(([^)]+)\)$/.exec(title);
  if (m) return `波段${m[1] === "High" ? "高点" : "低点"}（${m[2]}）`;

  m = /^(Bullish|Bearish) (BOS|CHoCH) \(([^)]+)\)$/.exec(title);
  if (m) return `${m[1] === "Bullish" ? "看涨" : "看跌"} ${m[2]}（${m[3]}）`;

  m = /^(Bullish|Bearish) FVG \(([^)]+)\)$/.exec(title);
  if (m) return `${m[1] === "Bullish" ? "看涨" : "看跌"} FVG（${m[2]}）`;

  m = /^MTF Confluence \[([^\]]+)\] \(([^)]+)\)$/.exec(title);
  if (m) return `多周期共振 [${m[1]}]（${m[2]}）`;

  m = /^Trading Range \(([^)]+)\)$/.exec(title);
  if (m) return `震荡区间（${m[1]!.replace("Mid ", "中轴 ")}）`;

  m = /^(Short|Long) Liq Cluster \[([^\]]+)\] \(Heat ([^)]+)\)$/.exec(title);
  if (m) return `${m[1] === "Short" ? "空头" : "多头"}强平簇 [${m[2]}]（热度 ${m[3]}）`;

  m = /^Renko Flip Level \(([^)]+)\)$/.exec(title);
  if (m) return `砖形图翻转价（${m[1]}）`;

  m = /^TLB (\d+)-Line Reversal \(([^)]+)\)$/.exec(title);
  if (m) return `三线反转 ${m[1]} 线翻转位（${m[2]}）`;

  m = /^Kagi Latest (Shoulder|Waist) \(([^)]+)\)$/.exec(title);
  if (m) return `卡吉最新${m[1] === "Shoulder" ? "肩位" : "腰位"}（${m[2]}）`;

  m = /^Prior Long Kagi Midpoint \(([^)]+)\)$/.exec(title);
  if (m) return `前长卡吉中点（${m[1]}）`;

  m = /^GP (.+)$/.exec(title);
  if (m) return `黄金口袋 ${m[1]}`;

  m = /^Fib 0 \((High|Low)\) · (.+)$/.exec(title);
  if (m) return `斐波那契 0（${m[1] === "High" ? "高点" : "低点"}）· ${m[2]}`;

  m = /^Fib 1 \((High|Low)\) · (.+)$/.exec(title);
  if (m) return `斐波那契 1（${m[1] === "High" ? "高点" : "低点"}）· ${m[2]}`;

  m = /^Fib (.+) · (.+)$/.exec(title);
  if (m) return `斐波那契 ${m[1]} · ${m[2]}`;

  m = /^Ext (.+) · (.+)$/.exec(title);
  if (m) return `延伸目标 ${m[1]} · ${m[2]}`;

  m = /^TL (Sup|Res) · (\d+)h · S(.+)$/.exec(title);
  if (m) return `${m[1] === "Sup" ? "支撑" : "阻力"}趋势线 · ${m[2]}次 · 评分${m[3]}`;

  m = /^Ch (Upper|Lower) · (\d+)h$/.exec(title);
  if (m) return `通道${m[1] === "Upper" ? "上轨" : "下轨"} · ${m[2]}次`;

  m = /^Env (Res|Sup) · (\d+)h$/.exec(title);
  if (m) return `包络${m[1] === "Res" ? "阻力" : "支撑"} · ${m[2]}次`;

  m = /^Long (White|Black) 50% (Support|Resistance) \(([^)]+)\)$/.exec(title);
  if (m) {
    const color = m[1] === "White" ? "长阳" : "长阴";
    const sr = m[2] === "Support" ? "支撑" : "阻力";
    return `${color} 50% ${sr}（${m[3]}）`;
  }

  m = /^(Rising|Falling) Window (Support|Resistance) \(([^)]+)\)$/.exec(title);
  if (m) {
    const dir = m[1] === "Rising" ? "向上跳空" : "向下跳空";
    const sr = m[2] === "Support" ? "支撑" : "阻力";
    return `${dir}窗口${sr}（${m[3]}）`;
  }

  return title;
}

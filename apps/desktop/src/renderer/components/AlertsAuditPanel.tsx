import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  INDICATOR_CONDITION_OPERATORS,
  INDICATOR_PRICE_FIELDS,
  OUTPUT_SOURCES,
  assertDecimalStr,
  isInstrumentAlertsPaused,
  resolveAlertSource,
  resolveAlertStatus,
  type AlertConditionKind,
  type AlertRule,
  type AlertTriggerEvent,
  type IndicatorAlertCondition,
  type IndicatorConditionOperator,
  type IndicatorOperand,
  type IndicatorPriceField,
  type OutputSource,
  type PluginSignalDirection,
  type SnapshotReason,
} from "@talaria/types";
import { useWorkbench, type IndicatorAlertPrefill } from "../context/WorkbenchContext.js";
import { formatLocalTimeSeconds, formatLocalTimestamp } from "../lib/format.js";
import {
  buildPluginParamDraft,
  coercePluginParamDraft,
  getSeriesCapablePlugins,
  isClassicPluginDescriptor,
  isPluginDescriptorEnabled,
  type PluginDescriptor,
} from "../lib/gateway-client.js";
import {
  formatIndicatorConditionSummary,
  localizeAlertTriggerMessage,
  localizeAuditAction,
  localizeAuditReason,
  localizePluginDisplayName,
  localizePluginParamLabel,
  localizePluginParamOption,
  localizePluginSeriesLabel,
  localizePluginSignalLabel,
  type WorkbenchLocale,
  type WorkbenchMessages,
} from "../lib/i18n.js";

export interface AlertsAuditPanelProps {
  readonly section?: "all" | "alerts" | "triggers" | "snapshots" | "audit";
}

export interface IndicatorOperandDraft {
  readonly kind: "series" | "price" | "constant";
  readonly pluginId: string;
  readonly seriesKey: string;
  readonly paramValues: Readonly<Record<string, string | boolean>>;
  readonly extraParams?: Readonly<Record<string, unknown>>;
  readonly priceField: IndicatorPriceField;
  readonly constantValue: string;
}

export interface IndicatorConditionDraft {
  readonly lhs: IndicatorOperandDraft;
  readonly op: IndicatorConditionOperator;
  readonly rhs: IndicatorOperandDraft;
}

export function createDefaultOperandDraft(
  kind: "series" | "price" | "constant",
  seriesPlugins: readonly PluginDescriptor[],
  prefill?: {
    readonly pluginId?: string;
    readonly seriesKey?: string;
    readonly params?: Readonly<Record<string, unknown>>;
    readonly priceField?: IndicatorPriceField;
    readonly constantValue?: string;
  },
): IndicatorOperandDraft {
  const matchedPlugin =
    (prefill?.pluginId
      ? seriesPlugins.find((p) => p.manifest.id === prefill.pluginId)
      : undefined) ?? seriesPlugins[0];
  const pluginId = prefill?.pluginId ?? matchedPlugin?.manifest.id ?? "";
  const seriesKeys = Object.keys(matchedPlugin?.manifest.seriesSchema ?? {});
  const seriesKey =
    prefill?.seriesKey && prefill.seriesKey.length > 0
      ? prefill.seriesKey
      : (seriesKeys[0] ?? "");
  const paramValues = matchedPlugin
    ? buildPluginParamDraft(matchedPlugin, prefill?.params)
    : {};
  return {
    kind,
    pluginId,
    seriesKey,
    paramValues,
    ...(prefill?.params !== undefined ? { extraParams: { ...prefill.params } } : {}),
    priceField: prefill?.priceField ?? "close",
    constantValue: prefill?.constantValue ?? "",
  };
}

export function operandDraftFromOperand(
  operand: IndicatorOperand,
  seriesPlugins: readonly PluginDescriptor[],
): IndicatorOperandDraft {
  if (operand.kind === "constant") {
    return createDefaultOperandDraft("constant", seriesPlugins, {
      constantValue: operand.value,
    });
  }
  if (operand.kind === "price") {
    return createDefaultOperandDraft("price", seriesPlugins, {
      priceField: operand.field,
    });
  }
  return createDefaultOperandDraft("series", seriesPlugins, {
    pluginId: operand.pluginId,
    seriesKey: operand.seriesKey,
    params: operand.params,
  });
}

export function createDefaultConditionDraft(
  seriesPlugins: readonly PluginDescriptor[],
): IndicatorConditionDraft {
  return {
    lhs: createDefaultOperandDraft(seriesPlugins.length > 0 ? "series" : "price", seriesPlugins),
    op: "cross_above",
    rhs: createDefaultOperandDraft("constant", seriesPlugins),
  };
}

export function coerceOperandDraft(
  draft: IndicatorOperandDraft,
  pluginById: ReadonlyMap<string, PluginDescriptor>,
  locale: WorkbenchLocale,
  t: WorkbenchMessages,
): IndicatorOperand {
  if (draft.kind === "constant") {
    const raw = draft.constantValue.trim();
    if (!raw) {
      throw new Error(t.indicatorAlert.requiredError);
    }
    try {
      return { kind: "constant", value: assertDecimalStr(raw) };
    } catch {
      throw new Error(t.indicatorAlert.invalidConstantError);
    }
  }
  if (draft.kind === "price") {
    return { kind: "price", field: draft.priceField };
  }
  const plugin = pluginById.get(draft.pluginId);
  if (!plugin || !draft.seriesKey) {
    throw new Error(t.indicatorAlert.requiredError);
  }
  const params = coercePluginParamDraft(plugin, draft.paramValues, {
    extraParams: draft.extraParams,
    formatIntegerError: (key, spec) =>
      t.mustBeInteger(localizePluginParamLabel(locale, key, spec.label)),
  });
  return {
    kind: "series",
    pluginId: plugin.manifest.id,
    seriesKey: draft.seriesKey,
    params,
  };
}

export function coerceIndicatorConditionDraft(
  draft: IndicatorConditionDraft,
  pluginById: ReadonlyMap<string, PluginDescriptor>,
  locale: WorkbenchLocale,
  t: WorkbenchMessages,
): IndicatorAlertCondition {
  return {
    kind: "indicator_condition",
    lhs: coerceOperandDraft(draft.lhs, pluginById, locale, t),
    op: draft.op,
    rhs: coerceOperandDraft(draft.rhs, pluginById, locale, t),
    evaluationMode: "on_bar_close",
  };
}

interface IndicatorOperandFieldsProps {
  readonly side: "lhs" | "rhs";
  readonly sideLabel: string;
  readonly draft: IndicatorOperandDraft;
  readonly seriesPlugins: readonly PluginDescriptor[];
  readonly pluginById: ReadonlyMap<string, PluginDescriptor>;
  readonly locale: WorkbenchLocale;
  readonly t: WorkbenchMessages;
  readonly testIdPrefix: string;
  readonly onChange: (next: IndicatorOperandDraft) => void;
}

function IndicatorOperandFields({
  side,
  sideLabel,
  draft,
  seriesPlugins,
  pluginById,
  locale,
  t,
  testIdPrefix,
  onChange,
}: IndicatorOperandFieldsProps) {
  const selectedPlugin =
    pluginById.get(draft.pluginId) ??
    seriesPlugins.find((p) => p.manifest.id === draft.pluginId) ??
    seriesPlugins[0];
  const seriesEntries = Object.entries(selectedPlugin?.manifest.seriesSchema ?? {});
  const hasPrefilledMissingSeries =
    draft.seriesKey.length > 0 && !seriesEntries.some(([k]) => k === draft.seriesKey);
  const paramEntries = Object.entries(selectedPlugin?.manifest.paramsSchema ?? {});

  const handleKindChange = (nextKind: "series" | "price" | "constant") => {
    if (nextKind === draft.kind) return;
    if (nextKind === "series") {
      const targetPlugin = selectedPlugin ?? seriesPlugins[0];
      if (!targetPlugin) {
        onChange({ ...draft, kind: "series" });
        return;
      }
      const nextSeriesKey = Object.keys(targetPlugin.manifest.seriesSchema ?? {})[0] ?? "";
      onChange({
        ...draft,
        kind: "series",
        pluginId: targetPlugin.manifest.id,
        seriesKey: draft.pluginId === targetPlugin.manifest.id && draft.seriesKey ? draft.seriesKey : nextSeriesKey,
        paramValues:
          draft.pluginId === targetPlugin.manifest.id && Object.keys(draft.paramValues).length > 0
            ? draft.paramValues
            : buildPluginParamDraft(targetPlugin),
      });
      return;
    }
    onChange({ ...draft, kind: nextKind });
  };

  const handlePluginChange = (nextPluginId: string) => {
    const nextPlugin = pluginById.get(nextPluginId);
    const firstSeries = Object.keys(nextPlugin?.manifest.seriesSchema ?? {})[0] ?? "";
    onChange({
      ...draft,
      pluginId: nextPluginId,
      seriesKey: firstSeries,
      paramValues: nextPlugin ? buildPluginParamDraft(nextPlugin) : {},
      extraParams: undefined,
    });
  };

  const handleParamChange = (paramKey: string, val: string | boolean) => {
    onChange({
      ...draft,
      paramValues: {
        ...draft.paramValues,
        [paramKey]: val,
      },
    });
  };

  return (
    <div className="indicator-operand-box" data-testid={`${testIdPrefix}-${side}-box`}>
      <div className="indicator-operand-head">
        <span className="indicator-operand-label">{sideLabel}</span>
        <select
          className="compact-input indicator-kind-select"
          data-testid={`${testIdPrefix}-${side}-kind`}
          aria-label={`${sideLabel} ${t.indicatorAlert.operandKindLabel}`}
          value={draft.kind}
          onChange={(e) => handleKindChange(e.target.value as "series" | "price" | "constant")}
        >
          <option value="series">{t.indicatorAlert.operandKinds.series}</option>
          <option value="price">{t.indicatorAlert.operandKinds.price}</option>
          <option value="constant">{t.indicatorAlert.operandKinds.constant}</option>
        </select>
      </div>

      {draft.kind === "series" && (
        seriesPlugins.length === 0 ? (
          <div className="mono-small muted-count" data-testid={`${testIdPrefix}-${side}-empty`}>
            {t.indicatorAlert.emptyIndicators}
          </div>
        ) : (
          <div className="indicator-series-controls">
            <div className="indicator-series-select-row">
              <select
                className="compact-input indicator-plugin-select"
                data-testid={`${testIdPrefix}-${side}-plugin`}
                aria-label={`${sideLabel} ${t.indicatorAlert.indicatorLabel}`}
                value={selectedPlugin?.manifest.id ?? draft.pluginId}
                onChange={(e) => handlePluginChange(e.target.value)}
              >
                {seriesPlugins.map((plugin) => {
                  const id = plugin.manifest.id;
                  const displayName = localizePluginDisplayName(
                    locale,
                    id,
                    plugin.manifest.displayName,
                  );
                  const originTag = isClassicPluginDescriptor(plugin)
                    ? t.indicatorAlert.classicBadge
                    : t.indicatorAlert.customBadge;
                  return (
                    <option key={id} value={id}>
                      {`${displayName} · ${originTag}`}
                    </option>
                  );
                })}
              </select>
              <select
                className="compact-input indicator-series-select"
                data-testid={`${testIdPrefix}-${side}-series`}
                aria-label={`${sideLabel} ${t.indicatorAlert.seriesLabel}`}
                value={draft.seriesKey}
                onChange={(e) => onChange({ ...draft, seriesKey: e.target.value })}
              >
                {seriesEntries.map(([key, meta]) => (
                  <option key={key} value={key}>
                    {localizePluginSeriesLabel(
                      locale,
                      selectedPlugin?.manifest.id ?? draft.pluginId,
                      key,
                      meta.label ?? key,
                    )}
                  </option>
                ))}
                {hasPrefilledMissingSeries && (
                  <option value={draft.seriesKey}>{draft.seriesKey}</option>
                )}
              </select>
            </div>

            {paramEntries.length > 0 && (
              <div className="indicator-params-grid">
                {paramEntries.map(([paramKey, spec]) => {
                  const fieldLabel = localizePluginParamLabel(
                    locale,
                    paramKey,
                    spec.label ?? paramKey,
                  );
                  const val =
                    draft.paramValues[paramKey] ??
                    (spec.type === "boolean"
                      ? Boolean(spec.defaultValue)
                      : String(spec.defaultValue ?? ""));
                  return (
                    <label
                      key={paramKey}
                      className="indicator-param-field"
                      title={`${selectedPlugin?.manifest.id ?? draft.pluginId}.${paramKey}`}
                    >
                      <span className="indicator-param-name">{fieldLabel}</span>
                      {spec.type === "boolean" ? (
                        <input
                          type="checkbox"
                          data-testid={`${testIdPrefix}-${side}-param-${paramKey}`}
                          checked={Boolean(val)}
                          onChange={(e) => handleParamChange(paramKey, e.target.checked)}
                        />
                      ) : spec.type === "enum" ? (
                        <select
                          className="compact-input"
                          data-testid={`${testIdPrefix}-${side}-param-${paramKey}`}
                          value={String(val)}
                          onChange={(e) => handleParamChange(paramKey, e.target.value)}
                        >
                          {spec.options.map((opt) => (
                            <option key={opt} value={opt}>
                              {localizePluginParamOption(locale, opt)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type={spec.type === "integer" ? "number" : "text"}
                          min={spec.type === "integer" ? spec.min : undefined}
                          max={spec.type === "integer" ? spec.max : undefined}
                          className="compact-input"
                          data-testid={`${testIdPrefix}-${side}-param-${paramKey}`}
                          value={String(val)}
                          onChange={(e) => handleParamChange(paramKey, e.target.value)}
                        />
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )
      )}

      {draft.kind === "price" && (
        <select
          className="compact-input"
          data-testid={`${testIdPrefix}-${side}-price-field`}
          aria-label={`${sideLabel} ${t.indicatorAlert.priceFieldLabel}`}
          value={draft.priceField}
          onChange={(e) =>
            onChange({ ...draft, priceField: e.target.value as IndicatorPriceField })
          }
        >
          {INDICATOR_PRICE_FIELDS.map((field) => (
            <option key={field} value={field}>
              {t.indicatorAlert.priceFields[field]}
            </option>
          ))}
        </select>
      )}

      {draft.kind === "constant" && (
        <input
          type="text"
          className="compact-input"
          data-testid={`${testIdPrefix}-${side}-constant`}
          aria-label={`${sideLabel} ${t.indicatorAlert.operandKinds.constant}`}
          placeholder={t.indicatorAlert.constantPlaceholder}
          value={draft.constantValue}
          onChange={(e) => onChange({ ...draft, constantValue: e.target.value })}
        />
      )}
    </div>
  );
}

export interface IndicatorConditionFieldsProps {
  readonly draft: IndicatorConditionDraft;
  readonly seriesPlugins: readonly PluginDescriptor[];
  readonly pluginById: ReadonlyMap<string, PluginDescriptor>;
  readonly locale: WorkbenchLocale;
  readonly t: WorkbenchMessages;
  readonly testIdPrefix?: string;
  readonly showHints?: boolean;
  readonly onChange: (next: IndicatorConditionDraft) => void;
}

export function IndicatorConditionFields({
  draft,
  seriesPlugins,
  pluginById,
  locale,
  t,
  testIdPrefix = "indicator",
  showHints = true,
  onChange,
}: IndicatorConditionFieldsProps) {
  return (
    <div className="indicator-condition-builder" data-testid={`${testIdPrefix}-condition-builder`}>
      <IndicatorOperandFields
        side="lhs"
        sideLabel={t.indicatorAlert.lhsLabel}
        draft={draft.lhs}
        seriesPlugins={seriesPlugins}
        pluginById={pluginById}
        locale={locale}
        t={t}
        testIdPrefix={testIdPrefix}
        onChange={(lhs) => onChange({ ...draft, lhs })}
      />

      <div className="indicator-op-row">
        <span className="indicator-op-label">{t.indicatorAlert.opLabel}</span>
        <select
          className="compact-input indicator-op-select"
          data-testid={`${testIdPrefix}-op-select`}
          aria-label={t.indicatorAlert.opLabel}
          value={draft.op}
          onChange={(e) =>
            onChange({ ...draft, op: e.target.value as IndicatorConditionOperator })
          }
        >
          {INDICATOR_CONDITION_OPERATORS.map((op) => (
            <option key={op} value={op}>
              {t.indicatorAlert.operators[op]}
            </option>
          ))}
        </select>
      </div>

      <IndicatorOperandFields
        side="rhs"
        sideLabel={t.indicatorAlert.rhsLabel}
        draft={draft.rhs}
        seriesPlugins={seriesPlugins}
        pluginById={pluginById}
        locale={locale}
        t={t}
        testIdPrefix={testIdPrefix}
        onChange={(rhs) => onChange({ ...draft, rhs })}
      />

      {showHints && (
        <div className="indicator-condition-hints mono-small">
          <span>{t.indicatorAlert.evaluationModeNote}</span>
          <span>{t.indicatorAlert.paramsHint}</span>
        </div>
      )}
    </div>
  );
}

function formatSignalLabel(
  signalName: string,
  plugin: PluginDescriptor | undefined,
  t: WorkbenchMessages,
  locale: WorkbenchLocale,
): string {
  if (signalName === "*") {
    return t.alertSignalAllOption;
  }
  const spec = plugin?.manifest.signalsSchema?.[signalName];
  const localized = localizePluginSignalLabel(locale, signalName, spec?.label);
  if (!spec) {
    return localized;
  }
  if (locale === "zh-CN" && localized !== signalName) {
    return `${localized}（${t.signalDirections[spec.direction]}）`;
  }
  return `${localized} (${signalName} · ${t.signalDirections[spec.direction]})`;
}

function formatTriggerSignalSummary(
  trig: AlertTriggerEvent,
  plugin: PluginDescriptor | undefined,
  alerts: readonly AlertRule[],
  t: WorkbenchMessages,
  locale: WorkbenchLocale,
): string | null {
  const emittedMatch = trig.message.match(
    /^Plugin\s+\S+\s+emitted\s+([A-Za-z0-9_.-]+)(?:\s+\((bullish|bearish|neutral)\))?/,
  );
  if (emittedMatch) {
    const signalName = emittedMatch[1]!;
    const direction = emittedMatch[2] as PluginSignalDirection | undefined;
    if (plugin?.manifest.signalsSchema?.[signalName]) {
      return formatSignalLabel(signalName, plugin, t, locale);
    }
    const localized = localizePluginSignalLabel(locale, signalName);
    return direction
      ? `${localized} (${t.signalDirections[direction]})`
      : localized;
  }

  const matchedRule = alerts.find((a) => a.alertId === trig.alertId);
  if (matchedRule && matchedRule.condition.kind === "plugin_signal") {
    return formatSignalLabel(matchedRule.condition.signalName, plugin, t, locale);
  }
  return null;
}

export function AlertsAuditPanel({ section = "all" }: AlertsAuditPanelProps = {}) {
  const {
    instrumentId,
    locale,
    messages: t,
    plugins,
    alerts,
    triggers,
    systemAnomalies = [],
    snapshots = [],
    freezingSnapshot = false,
    focusedReplay = null,
    bars,
    audits,
    inspectedSnapshot,
    indicatorAlertPrefill = null,
    createAlertRule,
    clearIndicatorAlertPrefill,
    pauseAlertRule,
    resumeAlertRule,
    disableAlertRule,
    freezeCurrentSnapshot,
    inspectSnapshot,
    clearInspectedSnapshot,
    setSystemHealthPanelOpen,
  } = useWorkbench();

  const [alertName, setAlertName] = useState("");
  const [alertKind, setAlertKind] = useState<AlertConditionKind>("price_cross_above");
  const [alertValue, setAlertValue] = useState("");
  const [selectedPluginId, setSelectedPluginId] = useState("");
  const [selectedSignalName, setSelectedSignalName] = useState("*");
  const [alertError, setAlertError] = useState<string | null>(null);
  const [alertSourceFilter, setAlertSourceFilter] = useState<"ALL" | OutputSource>("ALL");
  const [reasonFilter, setReasonFilter] = useState<"ALL" | SnapshotReason>("ALL");

  const nonDeactivatedAlerts = useMemo(
    () => alerts.filter((a) => resolveAlertStatus(a) !== "deactivated"),
    [alerts],
  );
  const activeAlertsCount = useMemo(
    () => nonDeactivatedAlerts.filter((a) => resolveAlertStatus(a) === "active").length,
    [nonDeactivatedAlerts],
  );
  const visibleAlerts = useMemo(
    () =>
      alertSourceFilter === "ALL"
        ? nonDeactivatedAlerts
        : nonDeactivatedAlerts.filter((a) => resolveAlertSource(a) === alertSourceFilter),
    [nonDeactivatedAlerts, alertSourceFilter],
  );

  const pluginById = useMemo(() => {
    const map = new Map<string, PluginDescriptor>();
    for (const plugin of plugins) {
      map.set(plugin.manifest.id, plugin);
    }
    return map;
  }, [plugins]);

  const seriesPlugins = useMemo(() => getSeriesCapablePlugins(plugins), [plugins]);
  const [conditionDraft, setConditionDraft] = useState<IndicatorConditionDraft>(() =>
    createDefaultConditionDraft(seriesPlugins),
  );
  const appliedPrefillRef = useRef<IndicatorAlertPrefill | null>(null);

  useEffect(() => {
    setConditionDraft((cur) => {
      let nextLhs = cur.lhs;
      let nextRhs = cur.rhs;
      let changed = false;
      if (
        cur.lhs.kind === "series" &&
        seriesPlugins.length > 0 &&
        !pluginById.has(cur.lhs.pluginId)
      ) {
        nextLhs = createDefaultOperandDraft("series", seriesPlugins);
        changed = true;
      }
      if (
        cur.rhs.kind === "series" &&
        seriesPlugins.length > 0 &&
        !pluginById.has(cur.rhs.pluginId)
      ) {
        nextRhs = createDefaultOperandDraft("series", seriesPlugins);
        changed = true;
      }
      return changed ? { ...cur, lhs: nextLhs, rhs: nextRhs } : cur;
    });
  }, [pluginById, seriesPlugins]);

  useEffect(() => {
    if (!indicatorAlertPrefill || appliedPrefillRef.current === indicatorAlertPrefill) {
      return;
    }
    appliedPrefillRef.current = indicatorAlertPrefill;
    setAlertKind("indicator_condition");
    setAlertError(null);
    const lhsDraft = createDefaultOperandDraft("series", seriesPlugins, {
      pluginId: indicatorAlertPrefill.pluginId,
      seriesKey: indicatorAlertPrefill.seriesKey,
      params: indicatorAlertPrefill.params,
    });
    const rhsDraft = indicatorAlertPrefill.rhs
      ? operandDraftFromOperand(indicatorAlertPrefill.rhs, seriesPlugins)
      : createDefaultOperandDraft("constant", seriesPlugins);
    setConditionDraft({
      lhs: lhsDraft,
      op: indicatorAlertPrefill.op ?? "cross_above",
      rhs: rhsDraft,
    });
    if (indicatorAlertPrefill.name) {
      setAlertName(indicatorAlertPrefill.name);
    } else {
      const targetPlugin = pluginById.get(indicatorAlertPrefill.pluginId);
      const display =
        indicatorAlertPrefill.displayName ??
        localizePluginDisplayName(
          locale,
          indicatorAlertPrefill.pluginId,
          targetPlugin?.manifest.displayName ?? indicatorAlertPrefill.pluginId,
        );
      setAlertName(display);
    }
  }, [indicatorAlertPrefill, locale, pluginById, seriesPlugins]);

  const signalPlugins = useMemo(
    () =>
      plugins.filter(
        (plugin) =>
          plugin.manifest.signalsSchema !== undefined &&
          Object.keys(plugin.manifest.signalsSchema).length > 0,
      ),
    [plugins],
  );

  const selectedSignalPlugin =
    signalPlugins.find((p) => p.manifest.id === selectedPluginId) ?? signalPlugins[0] ?? null;
  const effectivePluginId = selectedSignalPlugin?.manifest.id ?? "";
  const signalSchemaEntries = useMemo(
    () => Object.entries(selectedSignalPlugin?.manifest.signalsSchema ?? {}),
    [selectedSignalPlugin],
  );
  const effectiveSignalName =
    selectedSignalName === "*" ||
    signalSchemaEntries.some(([name]) => name === selectedSignalName)
      ? selectedSignalName
      : "*";
  const isSelectedPluginDisabled =
    selectedSignalPlugin !== null && !isPluginDescriptorEnabled(selectedSignalPlugin);

  const handleCreateAlert = async (event: FormEvent) => {
    event.preventDefault();
    setAlertError(null);
    if (alertKind === "plugin_signal") {
      if (!alertName.trim() || !effectivePluginId || !effectiveSignalName) {
        setAlertError(t.alertSignalRequiredError);
        return;
      }
      try {
        await createAlertRule({
          name: alertName.trim(),
          kind: "plugin_signal",
          pluginId: effectivePluginId,
          signalName: effectiveSignalName,
        });
        setAlertName("");
      } catch (error) {
        setAlertError(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    if (alertKind === "indicator_condition") {
      if (!alertName.trim()) {
        setAlertError(t.indicatorAlert.requiredError);
        return;
      }
      try {
        const compiled = coerceIndicatorConditionDraft(conditionDraft, pluginById, locale, t);
        await createAlertRule({
          name: alertName.trim(),
          kind: "indicator_condition",
          lhs: compiled.lhs,
          op: compiled.op,
          rhs: compiled.rhs,
          evaluationMode: compiled.evaluationMode,
        });
        setAlertName("");
        clearIndicatorAlertPrefill?.();
      } catch (error) {
        setAlertError(error instanceof Error ? error.message : String(error));
      }
      return;
    }

    if (!alertName.trim() || !alertValue.trim()) {
      setAlertError(t.alertRequiredError);
      return;
    }
    try {
      await createAlertRule({
        name: alertName.trim(),
        kind: alertKind,
        value: alertValue.trim(),
      });
      setAlertName("");
      setAlertValue("");
    } catch (error) {
      setAlertError(error instanceof Error ? error.message : String(error));
    }
  };

  const showAlerts = section === "all" || section === "alerts";
  const showTriggers = section === "all" || section === "triggers";
  const showSnapshots = section === "all" || section === "snapshots";
  const showAudit = section === "all" || section === "audit";

  const currentInstrumentAlertsPaused = useMemo(
    () => isInstrumentAlertsPaused(instrumentId, systemAnomalies),
    [instrumentId, systemAnomalies],
  );

  const filteredSnapshots = useMemo(
    () =>
      reasonFilter === "ALL"
        ? snapshots
        : snapshots.filter((snap) => snap.reason === reasonFilter),
    [snapshots, reasonFilter],
  );

  return (
    <div className="panel-body" data-testid="panel-alerts-audit">
      {showAlerts && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.alertsTitle}</h3>
            <span className="muted-count">{t.activeAlertsCount(activeAlertsCount)}</span>
          </div>
        )}

        {currentInstrumentAlertsPaused && (
          <div
            className="alerts-health-paused-banner"
            role="status"
            data-testid="alerts-health-paused-banner"
          >
            <span>{t.alertsHealthPausedBanner(instrumentId)}</span>
            {setSystemHealthPanelOpen && (
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="alerts-health-paused-open-health"
                onClick={() => setSystemHealthPanelOpen(true)}
              >
                {t.alertsHealthPausedAction}
              </button>
            )}
          </div>
        )}

        <form className="inline-form" onSubmit={(e) => void handleCreateAlert(e)}>
          <input
            type="text"
            className="compact-input"
            placeholder={t.alertNamePlaceholder}
            aria-label={t.alertNameAria}
            value={alertName}
            onChange={(e) => setAlertName(e.target.value)}
          />
          <select
            className="compact-input"
            aria-label={t.alertKindAria}
            value={alertKind}
            onChange={(e) => {
              setAlertError(null);
              setAlertKind(e.target.value as AlertConditionKind);
            }}
          >
            <option value="price_cross_above">{t.alertConditions.price_cross_above}</option>
            <option value="price_cross_below">{t.alertConditions.price_cross_below}</option>
            <option value="overlay_touch">{t.alertConditions.overlay_touch}</option>
            <option value="plugin_signal">{t.alertConditions.plugin_signal}</option>
            <option value="indicator_condition">{t.alertConditions.indicator_condition}</option>
          </select>

          {alertKind === "plugin_signal" ? (
            signalPlugins.length > 0 && (
              <>
                <select
                  className="compact-input alert-select-plugin"
                  data-testid="alert-plugin-select"
                  aria-label={t.alertPluginAria}
                  value={effectivePluginId}
                  onChange={(e) => {
                    setSelectedPluginId(e.target.value);
                    setSelectedSignalName("*");
                  }}
                >
                  {signalPlugins.map((plugin) => {
                    const id = plugin.manifest.id;
                    const displayName = localizePluginDisplayName(
                      locale,
                      id,
                      plugin.manifest.displayName,
                    );
                    const disabledSuffix =
                      !isPluginDescriptorEnabled(plugin)
                        ? ` (${t.alertPluginDisabledShort})`
                        : "";
                    return (
                      <option key={id} value={id}>
                        {`${displayName}${disabledSuffix}`}
                      </option>
                    );
                  })}
                </select>
                <select
                  className="compact-input alert-select-signal"
                  data-testid="alert-signal-select"
                  aria-label={t.alertSignalAria}
                  value={effectiveSignalName}
                  onChange={(e) => setSelectedSignalName(e.target.value)}
                >
                  <option value="*">{t.alertSignalAllOption}</option>
                  {signalSchemaEntries.map(([signalName]) => (
                    <option key={signalName} value={signalName}>
                      {formatSignalLabel(signalName, selectedSignalPlugin ?? undefined, t, locale)}
                    </option>
                  ))}
                </select>
              </>
            )
          ) : alertKind === "indicator_condition" ? null : (
            <input
              type="text"
              className="compact-input price-input"
              placeholder={
                alertKind === "overlay_touch"
                  ? t.alertTargetOverlayPlaceholder
                  : t.alertTargetPricePlaceholder
              }
              aria-label={t.alertTargetAria}
              value={alertValue}
              onChange={(e) => setAlertValue(e.target.value)}
            />
          )}

          <button
            type="submit"
            className="btn-primary btn-xs"
            disabled={alertKind === "plugin_signal" && signalPlugins.length === 0}
          >
            {t.createAlertBtn}
          </button>
        </form>

        {alertKind === "indicator_condition" && (
          <div className="indicator-alert-composer" data-testid="indicator-alert-composer">
            {indicatorAlertPrefill && (
              <div
                className="indicator-prefill-bar"
                data-testid="indicator-alert-prefill-badge"
              >
                <span className="kind-badge">{t.indicatorAlert.prefillActiveBadge}</span>
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  data-testid="indicator-alert-clear-prefill"
                  onClick={() => {
                    clearIndicatorAlertPrefill?.();
                    appliedPrefillRef.current = null;
                    setConditionDraft(createDefaultConditionDraft(seriesPlugins));
                  }}
                >
                  {t.indicatorAlert.clearPrefillBtn}
                </button>
              </div>
            )}
            <IndicatorConditionFields
              draft={conditionDraft}
              seriesPlugins={seriesPlugins}
              pluginById={pluginById}
              locale={locale}
              t={t}
              testIdPrefix="indicator"
              onChange={setConditionDraft}
            />
          </div>
        )}

        {alertKind === "plugin_signal" && signalPlugins.length === 0 && (
          <div className="empty-state alert-empty-signal-plugins" data-testid="empty-signal-plugins">
            {t.emptySignalPlugins}
          </div>
        )}

        {alertKind === "plugin_signal" && isSelectedPluginDisabled && (
          <div
            className="alert-warning-banner"
            role="status"
            data-testid="alert-form-disabled-plugin-warning"
          >
            {t.alertPluginDisabledWarning}
          </div>
        )}

        {alertError && <div className="form-error">{alertError}</div>}

        <div className="source-filter-row alert-source-filter-row" data-testid="alert-source-filters">
          <button
            type="button"
            className={`filter-chip${alertSourceFilter === "ALL" ? " is-active" : ""}`}
            data-testid="alert-source-filter-ALL"
            aria-pressed={alertSourceFilter === "ALL"}
            onClick={() => setAlertSourceFilter("ALL")}
          >
            {t.alertSourceFilterAll}
          </button>
          {OUTPUT_SOURCES.map((source) => {
            const active = alertSourceFilter === source;
            const count = nonDeactivatedAlerts.filter(
              (a) => resolveAlertSource(a) === source,
            ).length;
            return (
              <button
                key={source}
                type="button"
                className={`source-filter-chip source-chip-${source.toLowerCase()}${active ? " is-active" : ""}`}
                data-testid={`alert-source-filter-${source}`}
                aria-pressed={active}
                onClick={() => setAlertSourceFilter(active ? "ALL" : source)}
              >
                <span className={`source-dot source-dot-${source.toLowerCase()}`} aria-hidden="true" />
                <span>{t.outputSources[source]}</span>
                <span className="source-chip-count">{count}</span>
              </button>
            );
          })}
        </div>

        {visibleAlerts.length === 0 ? (
          <div className="empty-state" data-testid="empty-alerts">
            {t.emptyAlerts}
          </div>
        ) : (
          <div className="card-stack">
            {visibleAlerts.map((rule) => {
              const source = resolveAlertSource(rule);
              const status = resolveAlertStatus(rule);
              const pluginRuleCondition =
                rule.condition.kind === "plugin_signal" ? rule.condition : null;
              const indicatorRuleCondition =
                rule.condition.kind === "indicator_condition" ? rule.condition : null;
              const referencedPlugin = pluginRuleCondition
                ? pluginById.get(pluginRuleCondition.pluginId)
                : undefined;
              const isReferencedPluginDisabled =
                referencedPlugin !== undefined && !isPluginDescriptorEnabled(referencedPlugin);
              const localizedPluginName = pluginRuleCondition
                ? localizePluginDisplayName(
                    locale,
                    pluginRuleCondition.pluginId,
                    referencedPlugin?.manifest.displayName ?? pluginRuleCondition.pluginId,
                  )
                : null;
              const localizedSignalLabel = pluginRuleCondition
                ? formatSignalLabel(pluginRuleCondition.signalName, referencedPlugin, t, locale)
                : null;
              const indicatorConditionSummary = indicatorRuleCondition
                ? formatIndicatorConditionSummary(indicatorRuleCondition, pluginById, locale, t)
                : null;
              const isRuleHealthPaused =
                status === "active" && isInstrumentAlertsPaused(rule.instrumentId, systemAnomalies);

              return (
                <div
                  className={`item-card alert-card${status === "paused" || isRuleHealthPaused ? " is-paused" : ""}`}
                  key={rule.alertId}
                  data-testid={`alert-card-${rule.alertId}`}
                >
                  <div className="alert-card-row">
                    <div className="alert-rule-main">
                      <div className="badge-row">
                        <span
                          className={`source-badge source-${source.toLowerCase()}`}
                          data-testid={`alert-source-badge-${rule.alertId}`}
                        >
                          {t.outputSources[source]}
                        </span>
                        <span
                          className={`alert-status-badge status-${status}`}
                          data-testid={`alert-status-badge-${rule.alertId}`}
                        >
                          {t.alertStatuses[status]}
                        </span>
                        {isRuleHealthPaused && (
                          <span
                            className="alert-health-paused-badge"
                            data-testid={`alert-health-paused-badge-${rule.alertId}`}
                          >
                            {t.alertHealthPausedBadge}
                          </span>
                        )}
                        {indicatorRuleCondition && (
                          <span
                            className="kind-badge"
                            data-testid={`alert-eval-mode-${rule.alertId}`}
                          >
                            {t.indicatorAlert.onBarCloseBadge}
                          </span>
                        )}
                        {isReferencedPluginDisabled && (
                          <span
                            className="alert-disabled-badge"
                            data-testid={`alert-plugin-disabled-${rule.alertId}`}
                          >
                            {t.alertPluginDisabledBadge}
                          </span>
                        )}
                      </div>
                      <div
                        className="item-title wrap-anywhere"
                        data-testid={`alert-name-${rule.alertId}`}
                      >
                        {rule.name}
                      </div>
                      <div className="item-subtitle mono-small wrap-anywhere">
                        {rule.instrumentId} ({rule.timeframe}) · {t.alertConditions[rule.condition.kind]}
                        {"threshold" in rule.condition ? ` ${rule.condition.threshold}` : ""}
                        {"overlayId" in rule.condition ? ` ${rule.condition.overlayId}` : ""}
                        {pluginRuleCondition
                          ? ` · ${localizedPluginName} (${pluginRuleCondition.pluginId}) · ${localizedSignalLabel}`
                          : ""}
                        {indicatorConditionSummary ? ` · ${indicatorConditionSummary}` : ""}
                      </div>
                      {(rule.snapshotId || rule.actorId || rule.traceRef) && (
                        <div className="badge-row alert-attribution-row">
                          {rule.snapshotId && (
                            <button
                              type="button"
                              className="snapshot-link-btn"
                              data-testid={`alert-snapshot-${rule.alertId}`}
                              onClick={() =>
                                void inspectSnapshot(rule.snapshotId!, {
                                  triggerLabel: rule.name,
                                })
                              }
                            >
                              {t.snapshotBtn(rule.snapshotId)}
                            </button>
                          )}
                          {rule.actorId && (
                            <span className="mono-small wrap-anywhere">@{rule.actorId}</span>
                          )}
                          {rule.traceRef && (
                            <span className="mono-small wrap-anywhere">#{rule.traceRef}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="alert-rule-actions">
                      {source === "HUMAN" ? (
                        <>
                          {status === "active" && pauseAlertRule && (
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`pause-alert-${rule.alertId}`}
                              onClick={() => void pauseAlertRule(rule.alertId)}
                            >
                              {t.pauseBtn}
                            </button>
                          )}
                          {status === "paused" && resumeAlertRule && (
                            <button
                              type="button"
                              className="btn-primary btn-xs"
                              data-testid={`resume-alert-${rule.alertId}`}
                              onClick={() => void resumeAlertRule(rule.alertId)}
                            >
                              {t.resumeBtn}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            data-testid={`disable-alert-${rule.alertId}`}
                            onClick={() => void disableAlertRule(rule.alertId)}
                          >
                            {t.disableBtn}
                          </button>
                        </>
                      ) : (
                        <span
                          className="kind-badge alert-source-scope-hint"
                          data-testid={`alert-scope-hint-${rule.alertId}`}
                        >
                          {t.alertSourceScopeHint(t.outputSources[source])}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      )}

      {showTriggers && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.triggersTitle}</h3>
            <span className="muted-count">{triggers.length}</span>
          </div>
        )}

        {triggers.length === 0 ? (
          <div className="empty-state" data-testid="empty-triggers">
            {t.emptyTriggers}
          </div>
        ) : (
          <div className="card-stack">
            {triggers.slice(0, 10).map((trig) => {
              const triggerPlugin = trig.pluginId ? pluginById.get(trig.pluginId) : undefined;
              const triggerPluginLabel = trig.pluginId
                ? localizePluginDisplayName(
                    locale,
                    trig.pluginId,
                    triggerPlugin?.manifest.displayName ?? trig.pluginId,
                  )
                : null;
              const signalSummary = trig.pluginId
                ? formatTriggerSignalSummary(trig, triggerPlugin, alerts, t, locale)
                : null;
              const triggerDisplayMessage = localizeAlertTriggerMessage(trig.message, locale, {
                localizePluginName: (pluginId) => {
                  const p = pluginById.get(pluginId);
                  return localizePluginDisplayName(locale, pluginId, p?.manifest.displayName ?? pluginId);
                },
                localizeSignalLabel: (signalName) => localizePluginSignalLabel(locale, signalName),
              });

              return (
                <div
                  className="item-card trigger-card"
                  key={trig.triggerId}
                  data-testid={`trigger-card-${trig.triggerId}`}
                >
                  <div className="item-row">
                    <span className="item-title wrap-anywhere">{triggerDisplayMessage}</span>
                    <span className="mono-small trigger-price-label">@ {trig.triggerPrice}</span>
                  </div>
                  {trig.pluginId && (
                    <div
                      className="badge-row"
                      data-testid={`trigger-plugin-meta-${trig.triggerId}`}
                    >
                      <span className="source-badge source-script" title={trig.pluginId}>
                        {triggerPluginLabel}
                      </span>
                      {signalSummary && (
                        <span className="kind-badge wrap-anywhere">{signalSummary}</span>
                      )}
                    </div>
                  )}
                  <div className="item-row">
                    <button
                      type="button"
                      className="snapshot-link-btn"
                      onClick={() =>
                        void inspectSnapshot(trig.snapshotId, {
                          triggerTs: trig.triggerBar?.tsEvent ?? trig.tsTriggered,
                          triggerPrice: trig.triggerPrice,
                          triggerLabel: triggerDisplayMessage,
                        })
                      }
                    >
                      {trig.snapshotId}
                    </button>
                    <span className="muted-count">
                      {formatLocalTimeSeconds(trig.tsTriggered)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {inspectedSnapshot && (
          <div className="snapshot-drawer" data-testid="snapshot-inspector">
            <div className="item-row">
              <strong>{t.snapshotInspectorTitle(inspectedSnapshot.snapshotId)}</strong>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={clearInspectedSnapshot}
              >
                {t.closeBtn}
              </button>
            </div>
            <div className="snapshot-details mono-small">
              <div>
                {inspectedSnapshot.instrumentId} ({inspectedSnapshot.timeframe}) ·{" "}
                {t.localizeSnapshotReason(inspectedSnapshot.reason)}
              </div>
              <div>
                {t.snapshotStats(
                  inspectedSnapshot.barCount,
                  inspectedSnapshot.derivativeCount,
                  formatLocalTimestamp(inspectedSnapshot.cutoffTs),
                )}
              </div>
              <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
            </div>
          </div>
        )}
      </section>
      )}

      {showSnapshots && (
      <section className="panel-section" data-testid="snapshots-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.snapshotsTitle}</h3>
            <span className="muted-count">{t.snapshotsCount(filteredSnapshots.length)}</span>
          </div>
        )}

        <div className="snapshots-toolbar">
          <select
            className="compact-input"
            data-testid="snapshot-reason-filter"
            aria-label={t.snapshotReasonFilterAria}
            value={reasonFilter}
            onChange={(e) => setReasonFilter(e.target.value as "ALL" | SnapshotReason)}
          >
            <option value="ALL">{t.snapshotReasonFilterAll}</option>
            <option value="MANUAL_VIEW">{t.localizeSnapshotReason("MANUAL_VIEW")}</option>
            <option value="ALERT_TRIGGER">{t.localizeSnapshotReason("ALERT_TRIGGER")}</option>
            <option value="AGENT_PROPOSAL">{t.localizeSnapshotReason("AGENT_PROPOSAL")}</option>
            <option value="RESEARCH_AUDIT">{t.localizeSnapshotReason("RESEARCH_AUDIT")}</option>
          </select>
          {freezeCurrentSnapshot && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="panel-freeze-snapshot-btn"
              disabled={Boolean(focusedReplay) || freezingSnapshot || bars.length === 0}
              onClick={() => void freezeCurrentSnapshot()}
            >
              {freezingSnapshot ? t.freezingSnapshotBtn : t.snapshotFreezeCurrentBtn}
            </button>
          )}
        </div>

        {filteredSnapshots.length === 0 ? (
          <div className="empty-state" data-testid="empty-snapshots">
            {t.emptySnapshots}
          </div>
        ) : (
          <div className="card-stack">
            {filteredSnapshots.slice(0, 20).map((snap) => (
                <div
                  className="item-card trigger-card"
                  key={snap.snapshotId}
                  data-testid={`snapshot-card-${snap.snapshotId}`}
                >
                  <div className="item-row">
                    <button
                      type="button"
                      className="snapshot-link-btn"
                      data-testid={`snapshot-replay-trigger-${snap.snapshotId}`}
                      onClick={() =>
                        void inspectSnapshot(snap.snapshotId, {
                          triggerTs: snap.cutoffTs,
                          triggerLabel: t.localizeSnapshotReason(snap.reason),
                        })
                      }
                    >
                      {snap.snapshotId}
                    </button>
                    <span className="kind-badge">{t.localizeSnapshotReason(snap.reason)}</span>
                  </div>
                  <div className="item-row mono-small">
                    <span>
                      {snap.instrumentId} · {snap.timeframe}
                    </span>
                    <span className="muted-count">
                      {formatLocalTimestamp(snap.createdTs)}
                    </span>
                  </div>
                  <div className="snapshot-details mono-small">
                    <span>
                      {t.snapshotStats(
                        snap.barCount,
                        snap.derivativeCount,
                        formatLocalTimestamp(snap.cutoffTs),
                      )}
                    </span>
                  </div>
                </div>
              ))}
          </div>
        )}

        {section === "snapshots" && inspectedSnapshot && (
          <div className="snapshot-drawer" data-testid="snapshot-inspector">
            <div className="item-row">
              <strong>{t.snapshotInspectorTitle(inspectedSnapshot.snapshotId)}</strong>
              <button
                type="button"
                className="btn-secondary btn-xs"
                onClick={clearInspectedSnapshot}
              >
                {t.closeBtn}
              </button>
            </div>
            <div className="snapshot-details mono-small">
              <div>
                {inspectedSnapshot.instrumentId} ({inspectedSnapshot.timeframe}) ·{" "}
                {t.localizeSnapshotReason(inspectedSnapshot.reason)}
              </div>
              <div>
                {t.snapshotStats(
                  inspectedSnapshot.barCount,
                  inspectedSnapshot.derivativeCount,
                  formatLocalTimestamp(inspectedSnapshot.cutoffTs),
                )}
              </div>
              <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
            </div>
          </div>
        )}
      </section>
      )}

      {showAudit && (
      <section className="panel-section">
        {section === "all" && (
          <div className="section-header">
            <h3>{t.auditTitle}</h3>
            <span className="muted-count">{t.recentAuditsCount(audits.length)}</span>
          </div>
        )}
        {audits.length === 0 ? (
          <div className="empty-state">{t.emptyAudits}</div>
        ) : (
          <div className="audit-list">
            {audits.slice(0, 12).map((rec) => (
              <div className="audit-row" key={rec.requestId}>
                <span className={`audit-decision decision-${rec.decision.toLowerCase()}`}>
                  {t.auditDecisions[rec.decision]}
                </span>
                <span className="mono-small">{t.localizeAuditPrincipal(rec.principal)}</span>
                <span className="mono-small" title={rec.action}>
                  {localizeAuditAction(rec.action, locale)}
                </span>
                <span className="audit-reason wrap-anywhere">
                  {localizeAuditReason(rec.reason, locale)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
      )}
    </div>
  );
}

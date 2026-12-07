import { useEffect, useRef, useState, type FormEvent } from "react";
import { SlidersHorizontal } from "lucide-react";
import {
  OUTPUT_SOURCES,
  assertDecimalStr,
  type ChartOverlay,
  type OutputSource,
} from "@talaria/types";
import {
  OVERLAY_KIND_GROUP_MAP,
  useWorkbench,
  type OverlayKindFilterGroup,
} from "../context/WorkbenchContext.js";
import { summarizePluginParams } from "../lib/format.js";
import {
  localizePluginDisplayName,
  localizePluginKind,
  localizePluginParamLabel,
} from "../lib/i18n.js";
import { RAW_MARKET_DATA_PLUGIN_IDS } from "../lib/market-data-subpanes.js";

const KIND_GROUP_IDS: readonly OverlayKindFilterGroup[] = [
  "KEY_LEVEL",
  "MARKET_STRUCTURE",
  "TRENDLINE",
  "CHANNEL",
  "ANNOTATION",
  "DRAWING",
];

function formatGeometrySummary(overlay: ChartOverlay): string {
  const g = overlay.geometry;
  switch (g.kind) {
    case "key_level":
      return `@ ${g.price}`;
    case "zone":
    case "confluence_band":
      return `${g.lowerPrice} – ${g.upperPrice}`;
    case "trendline":
      return `${g.start.price} → ${g.end.price}`;
    case "channel":
      return `${g.lowerStart.price}..${g.upperStart.price}`;
    case "annotation":
      return `${g.anchor.price}: ${g.text}`;
    case "drawing": {
      const trimmedText = g.text?.value?.trim();
      const first = g.anchors[0];
      const last = g.anchors[g.anchors.length - 1];
      if (!first) return g.drawingType;
      if (trimmedText) return `${first.price}: ${trimmedText}`;
      if (g.anchors.length === 1) return `@ ${first.price}`;
      return `${first.price} → ${last!.price}`;
    }
  }
}

export interface PluginsOverlaysPanelProps {
  readonly section?: "all" | "plugins" | "overlays";
  readonly compactHeader?: boolean;
}

export function PluginsOverlaysPanel({
  section = "all",
  compactHeader = false,
}: PluginsOverlaysPanelProps = {}) {
  const {
    locale,
    messages: t,
    plugins,
    overlays,
    filteredOverlays,
    activeSources,
    activeKindGroups,
    focusedPluginId,
    focusedReplay,
    selectedOverlayIds = [],
    selectOverlay,
    togglePlugin,
    toggleSourceFilter,
    toggleKindGroupFilter,
    addHumanKeyLevel,
    editOverlayAsHuman,
  } = useWorkbench();
  const isReplay = Boolean(focusedReplay);

  const overlayRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const primarySelectedOverlayId = selectedOverlayIds[0] ?? null;

  useEffect(() => {
    if (!primarySelectedOverlayId) return;
    const el = overlayRowRefs.current.get(primarySelectedOverlayId);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [primarySelectedOverlayId]);

  const [expandedPlugins, setExpandedPlugins] = useState<Record<string, boolean>>({});
  const [paramDrafts, setParamDrafts] = useState<Record<string, Record<string, string>>>({});
  const [paramError, setParamError] = useState<string | null>(null);
  const [newLevelTitle, setNewLevelTitle] = useState("");
  const [newLevelPrice, setNewLevelPrice] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [editTitleDrafts, setEditTitleDrafts] = useState<Record<string, string>>({});
  const [editPriceDrafts, setEditPriceDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!focusedPluginId) return;
    setExpandedPlugins((prev) => ({ ...prev, [focusedPluginId]: true }));
  }, [focusedPluginId]);

  const getParamValue = (
    pluginId: string,
    key: string,
    currentParams: Record<string, unknown> | undefined,
    defaultVal: unknown,
  ): string => {
    const draft = paramDrafts[pluginId]?.[key];
    if (draft !== undefined) return draft;
    const live = currentParams?.[key] ?? defaultVal;
    return live !== undefined ? String(live) : "";
  };

  const handleAddKeyLevel = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const trimmedTitle = newLevelTitle.trim();
    const trimmedPrice = newLevelPrice.trim();
    if (!trimmedTitle) {
      setFormError(t.keyLevelTitleRequired);
      return;
    }
    try {
      const price = assertDecimalStr(trimmedPrice);
      await addHumanKeyLevel(trimmedTitle, price);
      setNewLevelTitle("");
      setNewLevelPrice("");
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    }
  };

  const showPlugins = section === "all" || section === "plugins";
  const showOverlays = section === "all" || section === "overlays";

  const indicatorPlugins = plugins.filter(
    (p) => p.manifest.kind === "indicator" && !RAW_MARKET_DATA_PLUGIN_IDS.has(p.manifest.id),
  );
  const structurePlugins = plugins.filter((p) => p.manifest.kind === "structure");
  const signalPlugins = plugins.filter(
    (p) => p.manifest.kind === "signal" || RAW_MARKET_DATA_PLUGIN_IDS.has(p.manifest.id),
  );
  const pluginGroups = [
    { key: "indicators", title: t.pluginGroupIndicators, items: indicatorPlugins },
    { key: "structures", title: t.pluginGroupStructures, items: structurePlugins },
    { key: "signals", title: t.pluginGroupSignals, items: signalPlugins },
  ].filter((group) => group.items.length > 0);

  return (
    <div className="panel-body" data-testid="panel-plugins-overlays">
      {showPlugins && (
        <section className="panel-section">
          {!(compactHeader && section !== "all") && (
            <div className="section-header">
              <h3>{t.pluginsTitle}</h3>
              <span className="muted-count">{t.pluginsLoadedCount(plugins.length)}</span>
            </div>
          )}
          <div className="card-stack compact-stack">
            {pluginGroups.map((group) => (
              <div
                className="plugin-group"
                data-testid={`plugin-group-${group.key}`}
                key={group.key}
              >
                <div className="plugin-group-header">
                  <span>{group.title}</span>
                  <span className="muted-count">{group.items.length}</span>
                </div>
                {group.items.map((plugin) => {
                  const id = plugin.manifest.id;
                  const enabled = plugin.config?.enabled ?? true;
                  const currentParams = plugin.config?.params ?? {};
                  const paramEntries = Object.entries(plugin.manifest.paramsSchema ?? {});
                  const paramSummary = summarizePluginParams(
                    plugin.manifest.paramsSchema,
                    currentParams,
                  );
                  const isExpanded = Boolean(expandedPlugins[id]);
                  const displayName = localizePluginDisplayName(
                    locale,
                    id,
                    plugin.manifest.displayName,
                  );
                  const kindLabel = RAW_MARKET_DATA_PLUGIN_IDS.has(id)
                    ? t.pluginKindSignalMonitor
                    : localizePluginKind(locale, plugin.manifest.kind);

                  return (
                    <div
                      className={`item-card plugin-compact-card ${enabled ? "is-enabled" : "is-disabled"}`}
                      key={id}
                    >
                      <div className="plugin-compact-header">
                        <label className="plugin-compact-main">
                          <input
                            type="checkbox"
                            aria-label={t.pluginToggleAria(id)}
                            checked={enabled}
                            onChange={(e) => {
                              void togglePlugin(id, e.target.checked, currentParams);
                            }}
                          />
                          <span className="plugin-compact-title" title={displayName}>
                            {displayName}
                          </span>
                          <span className="plugin-kind-tag">{kindLabel}</span>
                        </label>
                        <div className="plugin-compact-actions">
                          {paramSummary && (
                            <span className="plugin-param-summary">{paramSummary}</span>
                          )}
                          {paramEntries.length > 0 && (
                            <button
                              type="button"
                              className={`btn-icon-xs ${isExpanded ? "is-active" : ""}`}
                              data-testid={`plugin-params-btn-${id}`}
                              aria-label={t.pluginConfigBtnAria(id)}
                              aria-expanded={isExpanded}
                              data-tooltip={t.pluginConfigBtnAria(id)}
                              data-tooltip-placement="left"
                              onClick={() =>
                                setExpandedPlugins((prev) => ({
                                  ...prev,
                                  [id]: !prev[id],
                                }))
                              }
                            >
                              <SlidersHorizontal size={13} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>

                      {paramEntries.length > 0 && isExpanded && (
                        <div className="param-row plugin-compact-params">
                          {paramEntries.map(([key, spec]) => {
                            const val = getParamValue(id, key, currentParams, spec.defaultValue);
                            const paramLabel = localizePluginParamLabel(locale, key, spec.label);
                            if (spec.type === "boolean") {
                              const checked =
                                typeof paramDrafts[id]?.[key] === "string"
                                  ? paramDrafts[id][key] === "true"
                                  : Boolean(currentParams[key] ?? spec.defaultValue);
                              return (
                                <label className="param-field" key={key}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) =>
                                      setParamDrafts((prev) => ({
                                        ...prev,
                                        [id]: { ...(prev[id] ?? {}), [key]: String(e.target.checked) },
                                      }))
                                    }
                                  />
                                  <span>{paramLabel}</span>
                                </label>
                              );
                            }
                            if (spec.type === "enum") {
                              return (
                                <label className="param-field" key={key}>
                                  <span>{paramLabel}</span>
                                  <select
                                    className="compact-input"
                                    value={val}
                                    onChange={(e) =>
                                      setParamDrafts((prev) => ({
                                        ...prev,
                                        [id]: { ...(prev[id] ?? {}), [key]: e.target.value },
                                      }))
                                    }
                                  >
                                    {spec.options.map((opt) => (
                                      <option key={opt} value={opt}>
                                        {opt}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              );
                            }
                            return (
                              <label className="param-field" key={key}>
                                <span>{paramLabel}</span>
                                <input
                                  type={spec.type === "integer" ? "number" : "text"}
                                  className="compact-input"
                                  aria-label={`${id} ${key}`}
                                  value={val}
                                  onChange={(e) =>
                                    setParamDrafts((prev) => ({
                                      ...prev,
                                      [id]: { ...(prev[id] ?? {}), [key]: e.target.value },
                                    }))
                                  }
                                />
                              </label>
                            );
                          })}
                          <button
                            type="button"
                            className="btn-secondary btn-xs"
                            onClick={() => {
                              setParamError(null);
                              try {
                                const nextParams: Record<string, unknown> = { ...currentParams };
                                for (const [key, spec] of paramEntries) {
                                  const raw = paramDrafts[id]?.[key];
                                  if (raw === undefined || raw === "") continue;
                                  if (spec.type === "boolean") {
                                    nextParams[key] = raw === "true";
                                  } else if (spec.type === "integer") {
                                    const parsed = Number.parseInt(raw, 10);
                                    if (!Number.isSafeInteger(parsed)) {
                                      throw new TypeError(
                                        t.mustBeInteger(
                                          localizePluginParamLabel(locale, key, spec.label),
                                        ),
                                      );
                                    }
                                    nextParams[key] = parsed;
                                  } else if (spec.type === "decimal") {
                                    nextParams[key] = assertDecimalStr(raw.trim());
                                  } else {
                                    nextParams[key] = raw;
                                  }
                                }
                                void togglePlugin(id, enabled, nextParams);
                              } catch (error) {
                                setParamError(error instanceof Error ? error.message : String(error));
                              }
                            }}
                          >
                            {t.applyBtn}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {plugins.length > 0 && (
            <p className="plugin-separation-note" data-testid="plugin-separation-note">
              {t.pluginMarketDataSeparationNote}
            </p>
          )}
          {paramError && <div className="form-error">{paramError}</div>}
        </section>
      )}

      {showOverlays && (
        <section className="panel-section">
        {!(compactHeader && section !== "all") && (
          <div className="section-header">
            <h3>{t.overlaysTitle}</h3>
            <span className="muted-count">
              {t.overlaysShownCount(filteredOverlays.length, overlays.length)}
            </span>
          </div>
        )}

        <div className="filter-group">
          <span className="filter-label">{t.sourceFilterLabel}</span>
          <div className="chip-row">
            {OUTPUT_SOURCES.map((source: OutputSource) => {
              const active = activeSources.includes(source);
              return (
                <button
                  key={source}
                  type="button"
                  className={`filter-chip source-${source.toLowerCase()} ${active ? "is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => toggleSourceFilter(source)}
                >
                  {t.outputSources[source]}
                </button>
              );
            })}
          </div>
        </div>

        <div className="filter-group">
          <span className="filter-label">{t.kindFilterLabel}</span>
          <div className="chip-row">
            {KIND_GROUP_IDS.map((groupId) => {
              const active = activeKindGroups.includes(groupId);
              return (
                <button
                  key={groupId}
                  type="button"
                  className={`filter-chip ${active ? "is-active" : ""}`}
                  aria-pressed={active}
                  data-tooltip={OVERLAY_KIND_GROUP_MAP[groupId]
                    .map((k) => t.overlayKinds[k])
                    .join(", ")}
                  data-tooltip-placement="top"
                  onClick={() => toggleKindGroupFilter(groupId)}
                >
                  {t.kindGroups[groupId]}
                </button>
              );
            })}
          </div>
        </div>

        <form className="inline-form" onSubmit={(e) => void handleAddKeyLevel(e)}>
          <input
            type="text"
            className="compact-input"
            placeholder={t.keyLevelTitlePlaceholder}
            aria-label={t.keyLevelTitleAria}
            value={newLevelTitle}
            onChange={(e) => setNewLevelTitle(e.target.value)}
          />
          <input
            type="text"
            className="compact-input price-input"
            placeholder={t.keyLevelPricePlaceholder}
            aria-label={t.keyLevelPriceAria}
            value={newLevelPrice}
            onChange={(e) => setNewLevelPrice(e.target.value)}
          />
          <button type="submit" className="btn-primary btn-xs" disabled={isReplay}>
            {t.addHumanLevelBtn}
          </button>
        </form>
        {formError && <div className="form-error">{formError}</div>}

        <div className="card-stack">
          {filteredOverlays.length === 0 ? (
            <div className="empty-state">{t.emptyOverlays}</div>
          ) : (
            filteredOverlays.map((ov) => {
              const lastLineage = ov.lineage[ov.lineage.length - 1];
              const isSelected = selectedOverlayIds.includes(ov.overlayId);
              return (
                <div
                  className={`item-card overlay-row${isSelected ? " is-selected" : ""}`}
                  key={ov.overlayId}
                  ref={(el) => {
                    if (el) overlayRowRefs.current.set(ov.overlayId, el);
                    else overlayRowRefs.current.delete(ov.overlayId);
                  }}
                  data-testid={`overlay-row-${ov.overlayId}`}
                  data-selected={isSelected ? "true" : "false"}
                  aria-selected={isSelected}
                  onClick={(event) => {
                    const target = event.target as HTMLElement | null;
                    if (target?.closest("button, input, select, textarea, a")) {
                      return;
                    }
                    selectOverlay?.(ov.overlayId);
                  }}
                >
                  <div className="item-row">
                    <div className="badge-row">
                      <span className={`source-badge source-${ov.source.toLowerCase()}`}>
                        {t.outputSources[ov.source]}
                      </span>
                      <span className="kind-badge">{t.overlayKinds[ov.kind]}</span>
                    </div>
                    <span className="mono-small">{formatGeometrySummary(ov)}</span>
                  </div>
                  <div className="item-title wrap-anywhere">{ov.title}</div>
                  {lastLineage && (
                    <div
                      className="lineage-badge"
                      data-tooltip={t.lineageRootTitle(lastLineage.rootOverlayId)}
                      data-tooltip-placement="top"
                    >
                      {t.lineageSummary(
                        t.outputSources[lastLineage.previousSource],
                        t.outputSources[ov.source],
                        lastLineage.parentOverlayId,
                      )}
                    </div>
                  )}
                  {ov.source !== "HUMAN" && (
                    <div className="overlay-edit-row">
                      <input
                        type="text"
                        className="compact-input"
                        placeholder={`${ov.title} ${t.humanSuffix}`}
                        aria-label={t.editTitleAria(ov.overlayId)}
                        value={editTitleDrafts[ov.overlayId] ?? ""}
                        onChange={(e) =>
                          setEditTitleDrafts((prev) => ({
                            ...prev,
                            [ov.overlayId]: e.target.value,
                          }))
                        }
                      />
                      {ov.geometry.kind === "key_level" && (
                        <input
                          type="text"
                          className="compact-input price-input"
                          placeholder={ov.geometry.price}
                          aria-label={t.editPriceAria(ov.overlayId)}
                          value={editPriceDrafts[ov.overlayId] ?? ""}
                          onChange={(e) =>
                            setEditPriceDrafts((prev) => ({
                              ...prev,
                              [ov.overlayId]: e.target.value,
                            }))
                          }
                        />
                      )}
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        disabled={isReplay}
                        onClick={() => {
                          setFormError(null);
                          const nextTitle =
                            editTitleDrafts[ov.overlayId]?.trim() ||
                            `${ov.title} ${t.humanSuffix}`;
                          const rawPrice = editPriceDrafts[ov.overlayId]?.trim();
                          try {
                            const nextPrice = rawPrice ? assertDecimalStr(rawPrice) : undefined;
                            void editOverlayAsHuman(ov.overlayId, nextTitle, nextPrice);
                          } catch (error) {
                            setFormError(error instanceof Error ? error.message : String(error));
                          }
                        }}
                      >
                        {t.editAsHumanBtn}
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        </section>
      )}
    </div>
  );
}

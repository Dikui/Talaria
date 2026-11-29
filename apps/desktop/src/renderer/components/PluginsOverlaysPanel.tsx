import { useState, type FormEvent } from "react";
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

const KIND_GROUPS: ReadonlyArray<{ readonly id: OverlayKindFilterGroup; readonly label: string }> = [
  { id: "KEY_LEVEL", label: "KEY_LEVEL" },
  { id: "MARKET_STRUCTURE", label: "MARKET_STRUCTURE" },
  { id: "TRENDLINE", label: "TRENDLINE" },
  { id: "CHANNEL", label: "CHANNEL" },
  { id: "ANNOTATION", label: "ANNOTATION" },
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
  }
}

export function PluginsOverlaysPanel() {
  const {
    plugins,
    overlays,
    filteredOverlays,
    activeSources,
    activeKindGroups,
    togglePlugin,
    toggleSourceFilter,
    toggleKindGroupFilter,
    addHumanKeyLevel,
    editOverlayAsHuman,
  } = useWorkbench();

  const [paramDrafts, setParamDrafts] = useState<Record<string, Record<string, string>>>({});
  const [paramError, setParamError] = useState<string | null>(null);
  const [newLevelTitle, setNewLevelTitle] = useState("");
  const [newLevelPrice, setNewLevelPrice] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [editTitleDrafts, setEditTitleDrafts] = useState<Record<string, string>>({});
  const [editPriceDrafts, setEditPriceDrafts] = useState<Record<string, string>>({});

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
      setFormError("Key level title is required.");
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

  return (
    <div className="panel-body" data-testid="panel-plugins-overlays">
      <section className="panel-section">
        <div className="section-header">
          <h3>Deterministic Plugins</h3>
          <span className="muted-count">{plugins.length} loaded</span>
        </div>
        <div className="card-stack">
          {plugins.map((plugin) => {
            const id = plugin.manifest.id;
            const enabled = plugin.config?.enabled ?? true;
            const currentParams = plugin.config?.params ?? {};
            const paramEntries = Object.entries(plugin.manifest.paramsSchema ?? {});

            return (
              <div className="item-card" key={id}>
                <div className="item-row">
                  <div>
                    <div className="item-title">{plugin.manifest.displayName}</div>
                    <div className="item-subtitle">
                      {id} · {plugin.manifest.kind}
                    </div>
                  </div>
                  <label className="switch-label">
                    <input
                      type="checkbox"
                      aria-label={`Toggle ${id}`}
                      checked={enabled}
                      onChange={(e) => {
                        void togglePlugin(id, e.target.checked, currentParams);
                      }}
                    />
                    <span>{enabled ? "On" : "Off"}</span>
                  </label>
                </div>

                {paramEntries.length > 0 && (
                  <div className="param-row">
                    {paramEntries.map(([key, spec]) => {
                      const val = getParamValue(id, key, currentParams, spec.defaultValue);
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
                            <span>{spec.label ?? key}</span>
                          </label>
                        );
                      }
                      if (spec.type === "enum") {
                        return (
                          <label className="param-field" key={key}>
                            <span>{spec.label ?? key}</span>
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
                          <span>{spec.label ?? key}</span>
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
                                throw new TypeError(`${spec.label ?? key} must be an integer`);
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
                      Apply
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {paramError && <div className="form-error">{paramError}</div>}
      </section>

      <section className="panel-section">
        <div className="section-header">
          <h3>Single-Layer Chart Overlays</h3>
          <span className="muted-count">
            {filteredOverlays.length}/{overlays.length} shown
          </span>
        </div>

        <div className="filter-group">
          <span className="filter-label">Source</span>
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
                  {source}
                </button>
              );
            })}
          </div>
        </div>

        <div className="filter-group">
          <span className="filter-label">Kind</span>
          <div className="chip-row">
            {KIND_GROUPS.map((group) => {
              const active = activeKindGroups.includes(group.id);
              return (
                <button
                  key={group.id}
                  type="button"
                  className={`filter-chip ${active ? "is-active" : ""}`}
                  aria-pressed={active}
                  title={OVERLAY_KIND_GROUP_MAP[group.id].join(", ")}
                  onClick={() => toggleKindGroupFilter(group.id)}
                >
                  {group.label}
                </button>
              );
            })}
          </div>
        </div>

        <form className="inline-form" onSubmit={(e) => void handleAddKeyLevel(e)}>
          <input
            type="text"
            className="compact-input"
            placeholder="Human key level title"
            aria-label="Key level title"
            value={newLevelTitle}
            onChange={(e) => setNewLevelTitle(e.target.value)}
          />
          <input
            type="text"
            className="compact-input price-input"
            placeholder="Price (e.g. 50150.0)"
            aria-label="Key level price"
            value={newLevelPrice}
            onChange={(e) => setNewLevelPrice(e.target.value)}
          />
          <button type="submit" className="btn-primary btn-xs">
            Add Human Level
          </button>
        </form>
        {formError && <div className="form-error">{formError}</div>}

        <div className="card-stack">
          {filteredOverlays.length === 0 ? (
            <div className="empty-state">No overlays match the current filters.</div>
          ) : (
            filteredOverlays.map((ov) => {
              const lastLineage = ov.lineage[ov.lineage.length - 1];
              return (
                <div className="item-card" key={ov.overlayId}>
                  <div className="item-row">
                    <div className="badge-row">
                      <span className={`source-badge source-${ov.source.toLowerCase()}`}>
                        {ov.source}
                      </span>
                      <span className="kind-badge">{ov.kind}</span>
                    </div>
                    <span className="mono-small">{formatGeometrySummary(ov)}</span>
                  </div>
                  <div className="item-title wrap-anywhere">{ov.title}</div>
                  {lastLineage && (
                    <div className="lineage-badge" title={`Root: ${lastLineage.rootOverlayId}`}>
                      Lineage: {lastLineage.previousSource} → {ov.source} ({lastLineage.parentOverlayId})
                    </div>
                  )}
                  {ov.source !== "HUMAN" && (
                    <div className="overlay-edit-row">
                      <input
                        type="text"
                        className="compact-input"
                        placeholder={`${ov.title} (Human)`}
                        aria-label={`Edit title for ${ov.overlayId}`}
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
                          aria-label={`Edit price for ${ov.overlayId}`}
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
                        onClick={() => {
                          setFormError(null);
                          const nextTitle =
                            editTitleDrafts[ov.overlayId]?.trim() || `${ov.title} (Human)`;
                          const rawPrice = editPriceDrafts[ov.overlayId]?.trim();
                          try {
                            const nextPrice = rawPrice ? assertDecimalStr(rawPrice) : undefined;
                            void editOverlayAsHuman(ov.overlayId, nextTitle, nextPrice);
                          } catch (error) {
                            setFormError(error instanceof Error ? error.message : String(error));
                          }
                        }}
                      >
                        Edit as Human
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

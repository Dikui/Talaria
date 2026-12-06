import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Brush,
  CalendarRange,
  Circle,
  Eraser,
  Magnet,
  MessageSquare,
  Minus,
  MousePointer,
  Redo2,
  Ruler,
  Square,
  StickyNote,
  Tag,
  TrendingUp,
  Triangle,
  Type,
  Undo2,
} from "lucide-react";
import type { DrawingToolbarSnapshot } from "../../chart/drawing-bridge.js";
import type { PersistentDrawingTool } from "../../chart/overlay-drawing-codec.js";
import { useWorkbench } from "../context/WorkbenchContext.js";
import type { DrawingToolGroupKey } from "../lib/i18n.js";

export interface DrawingToolbarProps {
  readonly state: DrawingToolbarSnapshot;
  readonly disabled?: boolean;
  readonly onSelectTool: (tool: PersistentDrawingTool | null) => void;
  readonly onToggleMeasure: () => void;
  readonly onToggleEraser: () => void;
  readonly onCycleSnapMode: () => void;
  readonly onToggleStayMode?: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onDeleteSelected: () => boolean;
  readonly onCancelActive: () => boolean;
  readonly onReturnFocusToChart: () => void;
}

interface DrawingToolGroupConfig {
  readonly id: DrawingToolGroupKey;
  readonly tools: readonly PersistentDrawingTool[];
}

export const DRAWING_TOOL_GROUPS: readonly DrawingToolGroupConfig[] = [
  {
    id: "levels",
    tools: ["hline", "hray", "vline", "crossline"],
  },
  {
    id: "lines",
    tools: ["trendline", "ray", "extendedline", "arrow", "trendangle", "infoline"],
  },
  {
    id: "channels",
    tools: ["parallelchannel", "disjointchannel", "flattopbottom", "pitchfork"],
  },
  {
    id: "fibonacci",
    tools: [
      "fibretracement",
      "fibextensiontrend",
      "fibextension",
      "fibchannel",
      "fibtimezones",
      "fibfan",
    ],
  },
  {
    id: "shapes",
    tools: ["box", "triangle", "ellipse", "circle", "arc", "polyline", "path", "freehand"],
  },
  {
    id: "forecast",
    tools: [
      "position",
      "datepricerange",
      "headshoulders",
      "xabcd",
      "abcd",
      "elliottimpulse",
      "elliottcorrection",
    ],
  },
  {
    id: "annotations",
    tools: ["text", "callout", "pricelabel", "pricenote"],
  },
] as const;

const GROUP_SELECTION_STORAGE_KEY = "talaria.drawing.groupSelection.v1";

type GroupSelectionMap = Readonly<Record<DrawingToolGroupKey, PersistentDrawingTool>>;

function defaultGroupSelection(): GroupSelectionMap {
  return {
    levels: "hline",
    lines: "trendline",
    channels: "parallelchannel",
    fibonacci: "fibretracement",
    shapes: "box",
    forecast: "position",
    annotations: "text",
  };
}

function readStoredGroupSelection(): GroupSelectionMap {
  const defaults = defaultGroupSelection();
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(GROUP_SELECTION_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return defaults;
    const next: Record<DrawingToolGroupKey, PersistentDrawingTool> = { ...defaults };
    for (const group of DRAWING_TOOL_GROUPS) {
      const candidate = parsed[group.id];
      if (
        typeof candidate === "string" &&
        (group.tools as readonly string[]).includes(candidate)
      ) {
        next[group.id] = candidate as PersistentDrawingTool;
      }
    }
    return next;
  } catch {
    return defaults;
  }
}

function persistGroupSelection(selection: GroupSelectionMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(GROUP_SELECTION_STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function SvgIcon({ children }: { readonly children: React.ReactNode }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const TOOL_ICONS: Readonly<Record<PersistentDrawingTool, React.ReactNode>> = {
  // Levels & Axes
  hline: <Minus size={14} aria-hidden="true" />,
  hray: (
    <SvgIcon>
      <circle cx="4" cy="8" r="1.4" fill="currentColor" stroke="none" />
      <line x1="4" y1="8" x2="14" y2="8" />
    </SvgIcon>
  ),
  vline: (
    <SvgIcon>
      <line x1="8" y1="2" x2="8" y2="14" />
    </SvgIcon>
  ),
  crossline: (
    <SvgIcon>
      <line x1="2" y1="8" x2="14" y2="8" />
      <line x1="8" y1="2" x2="8" y2="14" />
    </SvgIcon>
  ),

  // Lines & Rays
  trendline: <TrendingUp size={14} aria-hidden="true" />,
  ray: (
    <SvgIcon>
      <circle cx="3.5" cy="12.5" r="1.4" fill="currentColor" stroke="none" />
      <line x1="3.5" y1="12.5" x2="13.5" y2="2.5" />
    </SvgIcon>
  ),
  extendedline: (
    <SvgIcon>
      <line x1="2" y1="14" x2="14" y2="2" />
      <polyline points="2,10.5 2,14 5.5,14" />
      <polyline points="10.5,2 14,2 14,5.5" />
    </SvgIcon>
  ),
  arrow: <ArrowUpRight size={14} aria-hidden="true" />,
  trendangle: (
    <SvgIcon>
      <line x1="2.5" y1="13" x2="13.5" y2="4" />
      <line x1="2.5" y1="13" x2="12" y2="13" />
      <path d="M8.5 13a5.5 5.5 0 0 0-1.4-3.7" />
    </SvgIcon>
  ),
  infoline: (
    <SvgIcon>
      <line x1="2.5" y1="13.5" x2="13.5" y2="2.5" />
      <rect x="6.5" y="7" width="7" height="5" rx="1" />
    </SvgIcon>
  ),

  // Channels & Pitchforks
  parallelchannel: (
    <SvgIcon>
      <line x1="2.5" y1="10.5" x2="11.5" y2="2.5" />
      <line x1="4.5" y1="13.5" x2="13.5" y2="5.5" />
    </SvgIcon>
  ),
  disjointchannel: (
    <SvgIcon>
      <line x1="2" y1="5" x2="14" y2="7" />
      <line x1="2" y1="13" x2="14" y2="9.5" />
    </SvgIcon>
  ),
  flattopbottom: (
    <SvgIcon>
      <line x1="2" y1="4.5" x2="14" y2="4.5" />
      <line x1="2" y1="13" x2="14" y2="8.5" />
    </SvgIcon>
  ),
  pitchfork: (
    <SvgIcon>
      <circle cx="3" cy="8" r="1.2" fill="currentColor" stroke="none" />
      <line x1="3" y1="8" x2="7" y2="8" />
      <polyline points="14,3.5 7,3.5 7,12.5 14,12.5" />
      <line x1="7" y1="8" x2="14" y2="8" />
    </SvgIcon>
  ),

  // Fibonacci Tools
  fibretracement: (
    <SvgIcon>
      <line x1="2.5" y1="3.5" x2="13.5" y2="3.5" />
      <line x1="2.5" y1="6.5" x2="13.5" y2="6.5" />
      <line x1="2.5" y1="9.5" x2="13.5" y2="9.5" />
      <line x1="2.5" y1="12.5" x2="13.5" y2="12.5" />
    </SvgIcon>
  ),
  fibextensiontrend: (
    <SvgIcon>
      <polyline points="2,13 6.5,6 9,9.5" />
      <line x1="9" y1="9.5" x2="14" y2="9.5" />
      <line x1="9" y1="6" x2="14" y2="6" />
      <line x1="9" y1="3" x2="14" y2="3" />
    </SvgIcon>
  ),
  fibextension: (
    <SvgIcon>
      <line x1="2.5" y1="3.5" x2="13.5" y2="3.5" />
      <line x1="2.5" y1="7" x2="13.5" y2="7" />
      <line x1="2.5" y1="10" x2="9.5" y2="10" />
      <line x1="2.5" y1="13" x2="9.5" y2="13" />
    </SvgIcon>
  ),
  fibchannel: (
    <SvgIcon>
      <line x1="2" y1="12" x2="12" y2="6" />
      <line x1="3.5" y1="14" x2="13.5" y2="8" />
      <line x1="4" y1="8.5" x2="14" y2="2.5" />
    </SvgIcon>
  ),
  fibtimezones: (
    <SvgIcon>
      <line x1="2.5" y1="3" x2="2.5" y2="13" />
      <line x1="5" y1="3" x2="5" y2="13" />
      <line x1="8.5" y1="3" x2="8.5" y2="13" />
      <line x1="13.5" y1="3" x2="13.5" y2="13" />
    </SvgIcon>
  ),
  fibfan: (
    <SvgIcon>
      <line x1="2.5" y1="13.5" x2="13" y2="3" />
      <line x1="2.5" y1="13.5" x2="14" y2="7.5" />
      <line x1="2.5" y1="13.5" x2="14" y2="11.5" />
    </SvgIcon>
  ),

  // Shapes & Brush
  box: <Square size={14} aria-hidden="true" />,
  triangle: <Triangle size={14} aria-hidden="true" />,
  ellipse: (
    <SvgIcon>
      <ellipse cx="8" cy="8" rx="6" ry="4" />
    </SvgIcon>
  ),
  circle: <Circle size={14} aria-hidden="true" />,
  arc: (
    <SvgIcon>
      <path d="M2.5 11.5a5.5 5.5 0 0 1 11 0" />
      <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
    </SvgIcon>
  ),
  polyline: (
    <SvgIcon>
      <polyline points="2,12 6,6 9.5,9.5 14,3.5" />
    </SvgIcon>
  ),
  path: (
    <SvgIcon>
      <polyline points="2.5,13 6,7.5 9.5,10 13.5,3.5" />
      <polyline points="11,3.5 13.5,3.5 13.5,6" />
    </SvgIcon>
  ),
  freehand: <Brush size={14} aria-hidden="true" />,

  // Forecast & Patterns
  position: (
    <SvgIcon>
      <rect x="3" y="3" width="10" height="5" />
      <rect x="3" y="8" width="10" height="5" />
      <line x1="2" y1="8" x2="14" y2="8" />
    </SvgIcon>
  ),
  datepricerange: <CalendarRange size={14} aria-hidden="true" />,
  headshoulders: (
    <SvgIcon>
      <polyline points="1.5,12 4,7 6,10.5 8,3.5 10,10.5 12,7 14.5,12" />
      <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
    </SvgIcon>
  ),
  xabcd: (
    <SvgIcon>
      <polyline points="2,12.5 5.5,4 8.5,10 11,5.5 14,12.5" />
    </SvgIcon>
  ),
  abcd: (
    <SvgIcon>
      <polyline points="2.5,12 6,4.5 10,11.5 13.5,4" />
    </SvgIcon>
  ),
  elliottimpulse: (
    <SvgIcon>
      <polyline points="2,13 4.5,8 6.5,10.5 10,3.5 11.5,7 14,2.5" />
    </SvgIcon>
  ),
  elliottcorrection: (
    <SvgIcon>
      <polyline points="2.5,4.5 6.5,11.5 10,6.5 13.5,12.5" />
    </SvgIcon>
  ),

  // Annotations
  text: <Type size={14} aria-hidden="true" />,
  callout: <MessageSquare size={14} aria-hidden="true" />,
  pricelabel: <Tag size={14} aria-hidden="true" />,
  pricenote: <StickyNote size={14} aria-hidden="true" />,
};

function StayDrawingIcon() {
  return (
    <SvgIcon>
      <path d="M2.5 13.5 4.2 9.5 10.5 3.2a1.4 1.4 0 0 1 2 2L6.2 11.5Z" />
      <rect x="9.5" y="9.5" width="4.5" height="4" rx="0.8" />
      <path d="M10.7 9.5V8.3a1.05 1.05 0 0 1 2.1 0v1.2" />
    </SvgIcon>
  );
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

export function DrawingToolbar({
  state,
  disabled = false,
  onSelectTool,
  onToggleMeasure,
  onToggleEraser,
  onCycleSnapMode,
  onToggleStayMode,
  onUndo,
  onRedo,
  onDeleteSelected,
  onCancelActive,
  onReturnFocusToChart,
}: DrawingToolbarProps) {
  const { messages: t } = useWorkbench();
  const toolbarRef = useRef<HTMLElement | null>(null);
  const [selectedByGroup, setSelectedByGroup] = useState<GroupSelectionMap>(readStoredGroupSelection);
  const [openGroupId, setOpenGroupId] = useState<DrawingToolGroupKey | null>(null);

  useEffect(() => {
    if (disabled && openGroupId !== null) {
      setOpenGroupId(null);
    }
  }, [disabled, openGroupId]);

  useEffect(() => {
    if (!openGroupId) return;
    const handleOutsidePointerDown = (event: MouseEvent) => {
      const root = toolbarRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        setOpenGroupId(null);
      }
    };
    window.addEventListener("mousedown", handleOutsidePointerDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsidePointerDown);
    };
  }, [openGroupId]);

  useEffect(() => {
    if (disabled) return;
    const handleCaptureDelete = (event: KeyboardEvent) => {
      if (isEditableKeyboardTarget(event.target)) {
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        if (onDeleteSelected()) {
          event.preventDefault();
          event.stopPropagation();
        }
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableKeyboardTarget(event.target)) {
        return;
      }
      if (event.key === "Escape") {
        if (openGroupId !== null) {
          setOpenGroupId(null);
          event.preventDefault();
          return;
        }
        if (onCancelActive()) {
          event.preventDefault();
          onReturnFocusToChart();
        }
        return;
      }
      if (event.defaultPrevented) {
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (!mod || event.altKey) {
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          onRedo();
        } else {
          onUndo();
        }
      } else if (lower === "y" && !event.shiftKey) {
        event.preventDefault();
        onRedo();
      }
    };

    window.addEventListener("keydown", handleCaptureDelete, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleCaptureDelete, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [disabled, onCancelActive, onDeleteSelected, onRedo, onReturnFocusToChart, onUndo, openGroupId]);

  const isSelectActive = state.activeTool === null && state.mode === null;
  const isMeasureActive = state.mode === "measure";
  const isEraserActive = state.mode === "eraser";
  const isMagnetActive = state.snapMode !== "off";
  const isStayActive = state.stayMode;

  const invokeAndRefocus = (
    event: React.MouseEvent<HTMLButtonElement>,
    action: () => void,
  ) => {
    if (disabled) return;
    action();
    event.currentTarget.blur();
    onReturnFocusToChart();
  };

  const pickToolFromFlyout = (
    groupId: DrawingToolGroupKey,
    toolId: PersistentDrawingTool,
    event: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (disabled) return;
    setSelectedByGroup((prev) => {
      if (prev[groupId] === toolId) return prev;
      const next = { ...prev, [groupId]: toolId };
      persistGroupSelection(next);
      return next;
    });
    setOpenGroupId(null);
    invokeAndRefocus(event, () => onSelectTool(toolId));
  };

  return (
    <nav
      ref={toolbarRef}
      className={`drawing-toolbar${disabled ? " is-disabled" : ""}`}
      data-testid="drawing-toolbar"
      data-disabled={disabled ? "true" : undefined}
      aria-disabled={disabled || undefined}
      aria-label={t.drawingToolbarAria}
      role="toolbar"
      aria-orientation="vertical"
    >
      <button
        type="button"
        className={`drawing-tool-btn ${isSelectActive ? "is-active" : ""}`}
        data-testid="drawing-tool-select"
        aria-label={t.drawingToolSelect}
        aria-pressed={isSelectActive}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolSelect}
        data-tooltip-placement="right"
        disabled={disabled}
        onClick={(e) => {
          setOpenGroupId(null);
          invokeAndRefocus(e, () => onSelectTool(null));
        }}
      >
        <MousePointer size={14} aria-hidden="true" />
      </button>

      {DRAWING_TOOL_GROUPS.map((group) => {
        const activeToolInGroup =
          state.activeTool !== null &&
          (group.tools as readonly string[]).includes(state.activeTool)
            ? (state.activeTool as PersistentDrawingTool)
            : null;
        const displayTool = activeToolInGroup ?? selectedByGroup[group.id] ?? group.tools[0]!;
        const isGroupActive = activeToolInGroup !== null;
        const isFlyoutOpen = openGroupId === group.id;
        const toolLabel = t.drawingTools[displayTool];
        const groupLabel = t.drawingToolGroups[group.id];

        return (
          <div
            key={group.id}
            className={`drawing-tool-group ${isFlyoutOpen ? "is-flyout-open" : ""}`}
            data-drawing-group={group.id}
          >
            <button
              type="button"
              className={`drawing-tool-btn ${isGroupActive ? "is-active" : ""}`}
              data-testid={`drawing-tool-${displayTool}`}
              data-drawing-tool={displayTool}
              aria-label={toolLabel}
              aria-pressed={isGroupActive}
              data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : toolLabel}
              data-tooltip-placement="right"
              disabled={disabled}
              onClick={(e) => {
                setOpenGroupId(null);
                invokeAndRefocus(e, () => onSelectTool(displayTool));
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (disabled) return;
                setOpenGroupId((cur) => (cur === group.id ? null : group.id));
              }}
            >
              {TOOL_ICONS[displayTool]}
            </button>

            <button
              type="button"
              className={`drawing-group-caret ${isFlyoutOpen ? "is-open" : ""}`}
              data-testid={`drawing-group-flyout-${group.id}`}
              aria-label={t.drawingGroupMoreAria(groupLabel)}
              data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingGroupMoreAria(groupLabel)}
              data-tooltip-placement="right"
              aria-haspopup="menu"
              aria-expanded={isFlyoutOpen}
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                if (disabled) return;
                setOpenGroupId((cur) => (cur === group.id ? null : group.id));
              }}
            >
              <svg width="5" height="5" viewBox="0 0 5 5" fill="currentColor" aria-hidden="true">
                <polygon points="5,0 5,5 0,5" />
              </svg>
            </button>

            {isFlyoutOpen && (
              <div
                className="drawing-tool-flyout"
                role="menu"
                data-testid={`drawing-flyout-${group.id}`}
                aria-label={groupLabel}
              >
                <div className="drawing-flyout-header">{groupLabel}</div>
                {group.tools.map((toolId) => {
                  const isActiveItem = state.activeTool === toolId;
                  const isRecentItem = displayTool === toolId;
                  return (
                    <button
                      key={toolId}
                      type="button"
                      role="menuitem"
                      className={`drawing-flyout-item ${
                        isActiveItem ? "is-active" : isRecentItem ? "is-recent" : ""
                      }`}
                      data-testid={`drawing-flyout-tool-${toolId}`}
                      data-drawing-tool={toolId}
                      onClick={(e) => pickToolFromFlyout(group.id, toolId, e)}
                    >
                      <span className="drawing-flyout-icon">{TOOL_ICONS[toolId]}</span>
                      <span className="drawing-flyout-label">{t.drawingTools[toolId]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      <div className="drawing-toolbar-divider" role="separator" />

      <button
        type="button"
        className={`drawing-tool-btn ${isMeasureActive ? "is-active" : ""}`}
        data-testid="drawing-tool-measure"
        aria-label={t.drawingToolMeasure}
        aria-pressed={isMeasureActive}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolMeasure}
        data-tooltip-placement="right"
        disabled={disabled}
        onClick={(e) => {
          setOpenGroupId(null);
          invokeAndRefocus(e, onToggleMeasure);
        }}
      >
        <Ruler size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className={`drawing-tool-btn ${isEraserActive ? "is-active" : ""}`}
        data-testid="drawing-tool-eraser"
        aria-label={t.drawingToolEraser}
        aria-pressed={isEraserActive}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolEraser}
        data-tooltip-placement="right"
        disabled={disabled}
        onClick={(e) => {
          setOpenGroupId(null);
          invokeAndRefocus(e, onToggleEraser);
        }}
      >
        <Eraser size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className={`drawing-tool-btn ${isMagnetActive ? "is-active" : ""}`}
        data-testid="drawing-tool-magnet"
        data-snap-mode={state.snapMode}
        aria-label={t.drawingToolMagnet(state.snapMode)}
        aria-pressed={isMagnetActive}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolMagnet(state.snapMode)}
        data-tooltip-placement="right"
        disabled={disabled}
        onClick={(e) => {
          setOpenGroupId(null);
          invokeAndRefocus(e, onCycleSnapMode);
        }}
      >
        <Magnet size={14} aria-hidden="true" />
        {state.snapMode !== "off" && (
          <span className="drawing-snap-badge" aria-hidden="true">
            {state.snapMode === "strong" ? "S" : "W"}
          </span>
        )}
      </button>

      <button
        type="button"
        className={`drawing-tool-btn ${isStayActive ? "is-active" : ""}`}
        data-testid="drawing-tool-stay"
        aria-label={t.drawingToolStayMode(isStayActive)}
        aria-pressed={isStayActive}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolStayMode(isStayActive)}
        data-tooltip-placement="right"
        disabled={disabled}
        onClick={(e) => {
          setOpenGroupId(null);
          if (onToggleStayMode) {
            invokeAndRefocus(e, onToggleStayMode);
          }
        }}
      >
        <StayDrawingIcon />
      </button>

      <button
        type="button"
        className="drawing-tool-btn"
        data-testid="drawing-tool-undo"
        aria-label={t.drawingToolUndo}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolUndo}
        data-tooltip-placement="right"
        disabled={disabled || !state.canUndo}
        onClick={(e) => {
          setOpenGroupId(null);
          invokeAndRefocus(e, onUndo);
        }}
      >
        <Undo2 size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="drawing-tool-btn"
        data-testid="drawing-tool-redo"
        aria-label={t.drawingToolRedo}
        data-tooltip={disabled ? t.snapshotReplayReadonlyTooltip : t.drawingToolRedo}
        data-tooltip-placement="right"
        disabled={disabled || !state.canRedo}
        onClick={(e) => {
          setOpenGroupId(null);
          invokeAndRefocus(e, onRedo);
        }}
      >
        <Redo2 size={14} aria-hidden="true" />
      </button>
    </nav>
  );
}

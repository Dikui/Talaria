import { useEffect } from "react";
import {
  Eraser,
  Magnet,
  Minus,
  MousePointer,
  Redo2,
  Ruler,
  Square,
  TrendingUp,
  Type,
  Undo2,
} from "lucide-react";
import type { DrawingToolbarSnapshot } from "../../chart/drawing-bridge.js";
import type { PersistentDrawingTool } from "../../chart/overlay-drawing-codec.js";
import { useWorkbench } from "../context/WorkbenchContext.js";

export interface DrawingToolbarProps {
  readonly state: DrawingToolbarSnapshot;
  readonly onSelectTool: (tool: PersistentDrawingTool | null) => void;
  readonly onToggleMeasure: () => void;
  readonly onToggleEraser: () => void;
  readonly onCycleSnapMode: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onDeleteSelected: () => boolean;
  readonly onCancelActive: () => boolean;
  readonly onReturnFocusToChart: () => void;
}

function ParallelChannelIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <line x1="2.5" y1="10.5" x2="11.5" y2="2.5" />
      <line x1="4.5" y1="13.5" x2="13.5" y2="5.5" />
    </svg>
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
  onSelectTool,
  onToggleMeasure,
  onToggleEraser,
  onCycleSnapMode,
  onUndo,
  onRedo,
  onDeleteSelected,
  onCancelActive,
  onReturnFocusToChart,
}: DrawingToolbarProps) {
  const { messages: t } = useWorkbench();

  useEffect(() => {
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
  }, [onCancelActive, onDeleteSelected, onRedo, onReturnFocusToChart, onUndo]);

  const isSelectActive = state.activeTool === null && state.mode === null;
  const isMeasureActive = state.mode === "measure";
  const isEraserActive = state.mode === "eraser";
  const isMagnetActive = state.snapMode !== "off";

  const invokeAndRefocus = (
    event: React.MouseEvent<HTMLButtonElement>,
    action: () => void,
  ) => {
    action();
    event.currentTarget.blur();
    onReturnFocusToChart();
  };

  const toolItems: ReadonlyArray<{
    readonly id: PersistentDrawingTool;
    readonly label: string;
    readonly icon: React.ReactNode;
  }> = [
    { id: "hline", label: t.drawingToolHline, icon: <Minus size={14} aria-hidden="true" /> },
    {
      id: "trendline",
      label: t.drawingToolTrendline,
      icon: <TrendingUp size={14} aria-hidden="true" />,
    },
    { id: "box", label: t.drawingToolBox, icon: <Square size={14} aria-hidden="true" /> },
    {
      id: "parallelchannel",
      label: t.drawingToolChannel,
      icon: <ParallelChannelIcon />,
    },
    { id: "text", label: t.drawingToolText, icon: <Type size={14} aria-hidden="true" /> },
  ];

  return (
    <nav
      className="drawing-toolbar"
      data-testid="drawing-toolbar"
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
        data-tooltip={t.drawingToolSelect}
        data-tooltip-placement="right"
        onClick={(e) => invokeAndRefocus(e, () => onSelectTool(null))}
      >
        <MousePointer size={14} aria-hidden="true" />
      </button>

      {toolItems.map((item) => {
        const active = state.activeTool === item.id;
        return (
          <button
            key={item.id}
            type="button"
            className={`drawing-tool-btn ${active ? "is-active" : ""}`}
            data-testid={`drawing-tool-${item.id}`}
            data-drawing-tool={item.id}
            aria-label={item.label}
            aria-pressed={active}
            data-tooltip={item.label}
            data-tooltip-placement="right"
            onClick={(e) => invokeAndRefocus(e, () => onSelectTool(item.id))}
          >
            {item.icon}
          </button>
        );
      })}

      <div className="drawing-toolbar-divider" role="separator" />

      <button
        type="button"
        className={`drawing-tool-btn ${isMeasureActive ? "is-active" : ""}`}
        data-testid="drawing-tool-measure"
        aria-label={t.drawingToolMeasure}
        aria-pressed={isMeasureActive}
        data-tooltip={t.drawingToolMeasure}
        data-tooltip-placement="right"
        onClick={(e) => invokeAndRefocus(e, onToggleMeasure)}
      >
        <Ruler size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className={`drawing-tool-btn ${isEraserActive ? "is-active" : ""}`}
        data-testid="drawing-tool-eraser"
        aria-label={t.drawingToolEraser}
        aria-pressed={isEraserActive}
        data-tooltip={t.drawingToolEraser}
        data-tooltip-placement="right"
        onClick={(e) => invokeAndRefocus(e, onToggleEraser)}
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
        data-tooltip={t.drawingToolMagnet(state.snapMode)}
        data-tooltip-placement="right"
        onClick={(e) => invokeAndRefocus(e, onCycleSnapMode)}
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
        className="drawing-tool-btn"
        data-testid="drawing-tool-undo"
        aria-label={t.drawingToolUndo}
        data-tooltip={t.drawingToolUndo}
        data-tooltip-placement="right"
        disabled={!state.canUndo}
        onClick={(e) => invokeAndRefocus(e, onUndo)}
      >
        <Undo2 size={14} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="drawing-tool-btn"
        data-testid="drawing-tool-redo"
        aria-label={t.drawingToolRedo}
        data-tooltip={t.drawingToolRedo}
        data-tooltip-placement="right"
        disabled={!state.canRedo}
        onClick={(e) => invokeAndRefocus(e, onRedo)}
      >
        <Redo2 size={14} aria-hidden="true" />
      </button>
    </nav>
  );
}

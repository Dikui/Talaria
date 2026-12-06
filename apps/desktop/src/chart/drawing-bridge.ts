import type {
  DrawingMode,
  DrawingTypeKey,
  SerializedDrawing,
  SnapMode,
  Vela,
} from "@luxalgo/vela";
import type {
  ChartOverlay,
  ChartOverlayGeometry,
  ChartOverlayKind,
  DecimalStr,
  OutputSource,
} from "@talaria/types";
import {
  areOverlayGeometriesEquivalent,
  buildDefaultOverlayTitle,
  getOverlayDrawingStyle,
  isEditableDrawingOverlay,
  overlayToSerializedDrawing,
  serializedDrawingToOverlayGeometry,
  velaTypeToOverlayKind,
  type PersistentDrawingTool,
  type PriceQuantizationSpec,
} from "./overlay-drawing-codec.js";

export interface DrawingBridgeContext extends PriceQuantizationSpec {
  readonly instrumentId: string;
  readonly fallbackEndTs?: number;
}

export interface CreateCanvasOverlayInput {
  readonly overlayId: string;
  readonly kind: Exclude<ChartOverlayKind, "confluence_band">;
  readonly title: string;
  readonly geometry: ChartOverlayGeometry;
}

export interface DrawingBridgeCallbacks {
  readonly onCreateOverlay?: (
    input: CreateCanvasOverlayInput,
  ) => Promise<ChartOverlay | null | void> | ChartOverlay | null | void;
  readonly onEditOverlayGeometry?: (
    overlayId: string,
    geometry: ChartOverlayGeometry,
    title?: string,
  ) => Promise<ChartOverlay | null | void> | ChartOverlay | null | void;
  readonly onSelectionChanged?: (overlayIds: readonly string[]) => void;
}

export interface DrawingToolbarSnapshot {
  readonly supported: boolean;
  readonly activeTool: DrawingTypeKey | null;
  readonly mode: DrawingMode;
  readonly snapMode: SnapMode;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

interface SyncedOverlayRecord {
  readonly geometry: ChartOverlayGeometry;
  readonly source: OutputSource;
  readonly title: string;
}

const DEFAULT_TOOLBAR_SNAPSHOT: DrawingToolbarSnapshot = {
  supported: false,
  activeTool: null,
  mode: null,
  snapMode: "off",
  canUndo: false,
  canRedo: false,
};

function defaultGenerateOverlayId(): string {
  return `ov-human-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Bridges Vela's imperative `chart.drawings` subsystem with Talaria's persistent
 * `ChartOverlay` model without routing high-frequency canvas gestures through React state.
 */
export class DrawingBridge {
  private chart: Vela | null = null;
  private context: DrawingBridgeContext;
  private callbacks: DrawingBridgeCallbacks;
  private readonly generateOverlayId: () => string;

  private readonly unsubs: Array<() => void> = [];
  private readonly drawingIdToOverlayId = new Map<string, string>();
  private readonly overlayIdToDrawingId = new Map<string, string>();
  private readonly syncedOverlayMeta = new Map<string, SyncedOverlayRecord>();
  private readonly pendingCreatedDrawingIds = new Set<string>();
  private readonly toolbarListeners = new Set<(state: DrawingToolbarSnapshot) => void>();

  private lastSyncedInstrumentId: string | null = null;
  private hasInitialLoad = false;
  private isSyncingFromCore = false;

  constructor(
    initialContext: DrawingBridgeContext,
    callbacks: DrawingBridgeCallbacks = {},
    generateOverlayId: () => string = defaultGenerateOverlayId,
  ) {
    this.context = initialContext;
    this.callbacks = callbacks;
    this.generateOverlayId = generateOverlayId;
  }

  setCallbacks(callbacks: DrawingBridgeCallbacks): void {
    this.callbacks = callbacks;
  }

  attach(chart: Vela, context: DrawingBridgeContext): void {
    this.detach();
    this.chart = chart;
    this.context = context;
    this.lastSyncedInstrumentId = context.instrumentId;
    this.hasInitialLoad = false;

    this.unsubs.push(
      chart.on("drawing:created", ({ id }) => this.handleDrawingCreated(id)),
      chart.on("drawing:edited", ({ id }) => this.handleDrawingEdited(id)),
      chart.on("drawing:removed", ({ id }) => this.handleDrawingRemoved(id)),
      chart.on("drawing:selected", ({ ids }) => this.handleSelectionChanged(ids)),
      chart.on("drawing:tool", () => this.notifyToolbarListeners()),
      chart.on("drawing:mode", () => this.notifyToolbarListeners()),
      chart.on("drawing:snap", () => this.notifyToolbarListeners()),
      chart.on("drawing:history", () => this.notifyToolbarListeners()),
      chart.on("drawing:replaced", () => this.notifyToolbarListeners()),
    );

    this.notifyToolbarListeners();
  }

  detach(): void {
    while (this.unsubs.length > 0) {
      const unsub = this.unsubs.pop()!;
      try {
        unsub();
      } catch {
        // Ignore unsubscribe failures during teardown
      }
    }
    this.chart = null;
    this.drawingIdToOverlayId.clear();
    this.overlayIdToDrawingId.clear();
    this.syncedOverlayMeta.clear();
    this.pendingCreatedDrawingIds.clear();
    this.hasInitialLoad = false;
    this.lastSyncedInstrumentId = null;
    this.notifyToolbarListeners();
  }

  onInstrumentChanged(nextInstrumentId: string): void {
    this.context = { ...this.context, instrumentId: nextInstrumentId };
    if (this.lastSyncedInstrumentId === nextInstrumentId) {
      return;
    }
    this.lastSyncedInstrumentId = nextInstrumentId;
    this.drawingIdToOverlayId.clear();
    this.overlayIdToDrawingId.clear();
    this.syncedOverlayMeta.clear();
    this.pendingCreatedDrawingIds.clear();
    this.hasInitialLoad = false;

    if (this.chart) {
      this.runWithCoreGuard(() => {
        if (this.chart && this.chart.drawings.all().length > 0) {
          this.chart.drawings.fromJSON({ version: 1, drawings: [] });
        }
      });
    }
    this.notifyToolbarListeners();
  }

  syncOverlays(overlays: readonly ChartOverlay[], context: DrawingBridgeContext): void {
    const prevInstrumentId = this.context.instrumentId;
    this.context = context;
    if (!this.chart) return;

    if (prevInstrumentId !== context.instrumentId || this.lastSyncedInstrumentId !== context.instrumentId) {
      this.onInstrumentChanged(context.instrumentId);
    }

    const editable = overlays.filter(
      (ov) => ov.instrumentId === context.instrumentId && isEditableDrawingOverlay(ov),
    );

    if (!this.hasInitialLoad) {
      this.loadFullOverlaySet(editable);
      return;
    }

    const nextById = new Map<string, ChartOverlay>();
    for (const ov of editable) {
      nextById.set(ov.overlayId, ov);
    }

    this.runWithCoreGuard(() => {
      if (!this.chart) return;

      // 1. Re-bind existing Vela drawings when a non-HUMAN overlay transitions to HUMAN with lineage
      for (const ov of editable) {
        if (this.overlayIdToDrawingId.has(ov.overlayId) || ov.lineage.length === 0) {
          continue;
        }
        const matchedParentId = this.findRebindableParentId(ov, nextById);
        if (!matchedParentId) continue;

        const drawingId = this.overlayIdToDrawingId.get(matchedParentId);
        if (!drawingId) continue;

        this.overlayIdToDrawingId.delete(matchedParentId);
        this.syncedOverlayMeta.delete(matchedParentId);
        this.overlayIdToDrawingId.set(ov.overlayId, drawingId);
        this.drawingIdToOverlayId.set(drawingId, ov.overlayId);

        const serialized = overlayToSerializedDrawing(ov, {
          drawingId,
          fallbackEndTs: this.context.fallbackEndTs,
        });
        if (serialized) {
          this.chart.drawings.update(drawingId, {
            anchors: serialized.anchors,
            style: serialized.style,
            ...(serialized.text ? { text: serialized.text } : {}),
          });
          this.syncedOverlayMeta.set(ov.overlayId, {
            geometry: ov.geometry,
            source: ov.source,
            title: ov.title,
          });
        }
      }

      // 2. Remove drawings whose overlays are no longer active/present
      for (const [overlayId, drawingId] of Array.from(this.overlayIdToDrawingId.entries())) {
        if (!nextById.has(overlayId)) {
          this.chart.drawings.remove(drawingId);
          this.overlayIdToDrawingId.delete(overlayId);
          this.drawingIdToOverlayId.delete(drawingId);
          this.syncedOverlayMeta.delete(overlayId);
        }
      }

      // 3. Add newly created overlays or update only overlays whose geometry/source/title changed
      for (const ov of editable) {
        const existingDrawingId = this.overlayIdToDrawingId.get(ov.overlayId);
        if (!existingDrawingId) {
          const serialized = overlayToSerializedDrawing(ov, {
            fallbackEndTs: this.context.fallbackEndTs,
          });
          if (!serialized) continue;

          if (this.chart.drawings.supported) {
            const added = this.chart.drawings.add(serialized.type, {
              paneId: serialized.paneId,
              anchors: serialized.anchors,
              style: serialized.style,
              ...(serialized.text ? { text: serialized.text } : {}),
              ...(serialized.props ? { props: serialized.props } : {}),
            });
            if (added) {
              this.overlayIdToDrawingId.set(ov.overlayId, added.id);
              this.drawingIdToOverlayId.set(added.id, ov.overlayId);
              this.syncedOverlayMeta.set(ov.overlayId, {
                geometry: ov.geometry,
                source: ov.source,
                title: ov.title,
              });
            }
          } else {
            // Headless/non-interactive renderer fallback: sync via fromJSON to keep model accurate
            this.loadFullOverlaySet(editable);
            return;
          }
          continue;
        }

        const prevMeta = this.syncedOverlayMeta.get(ov.overlayId);
        const unchanged =
          prevMeta !== undefined &&
          prevMeta.source === ov.source &&
          prevMeta.title === ov.title &&
          areOverlayGeometriesEquivalent(prevMeta.geometry, ov.geometry);
        if (unchanged) {
          continue;
        }

        const serialized = overlayToSerializedDrawing(ov, {
          drawingId: existingDrawingId,
          fallbackEndTs: this.context.fallbackEndTs,
        });
        if (!serialized) continue;

        this.chart.drawings.update(existingDrawingId, {
          anchors: serialized.anchors,
          style: serialized.style,
          ...(serialized.text ? { text: serialized.text } : {}),
        });
        this.syncedOverlayMeta.set(ov.overlayId, {
          geometry: ov.geometry,
          source: ov.source,
          title: ov.title,
        });
      }
    });

    this.notifyToolbarListeners();
  }

  getToolbarState(): DrawingToolbarSnapshot {
    if (!this.chart) {
      return DEFAULT_TOOLBAR_SNAPSHOT;
    }
    return {
      supported: this.chart.drawings.supported,
      activeTool: this.chart.drawings.getTool(),
      mode: this.chart.drawings.getMode(),
      snapMode: this.chart.drawings.getSnapMode(),
      canUndo: this.chart.drawings.canUndo(),
      canRedo: this.chart.drawings.canRedo(),
    };
  }

  subscribeToolbarState(listener: (state: DrawingToolbarSnapshot) => void): () => void {
    this.toolbarListeners.add(listener);
    listener(this.getToolbarState());
    return () => {
      this.toolbarListeners.delete(listener);
    };
  }

  setTool(tool: PersistentDrawingTool | null): void {
    if (!this.chart) return;
    if (tool === null) {
      if (this.chart.drawings.getMode() !== null) {
        this.chart.drawings.setMode(null);
      }
      if (this.chart.drawings.getTool() !== null) {
        this.chart.drawings.setTool(null);
      }
    } else {
      if (this.chart.drawings.getMode() !== null) {
        this.chart.drawings.setMode(null);
      }
      this.chart.drawings.setTool(tool);
    }
    this.notifyToolbarListeners();
  }

  toggleMeasure(): void {
    if (!this.chart) return;
    const next: DrawingMode = this.chart.drawings.getMode() === "measure" ? null : "measure";
    if (next !== null && this.chart.drawings.getTool() !== null) {
      this.chart.drawings.setTool(null);
    }
    this.chart.drawings.setMode(next);
    this.notifyToolbarListeners();
  }

  cycleSnapMode(): void {
    if (!this.chart) return;
    const cur = this.chart.drawings.getSnapMode();
    const next: SnapMode = cur === "off" ? "weak" : cur === "weak" ? "strong" : "off";
    this.chart.drawings.setSnapMode(next);
    this.notifyToolbarListeners();
  }

  setSnapMode(mode: SnapMode): void {
    if (!this.chart) return;
    this.chart.drawings.setSnapMode(mode);
    this.notifyToolbarListeners();
  }

  undo(): void {
    if (!this.chart) return;
    this.chart.drawings.undo();
    this.notifyToolbarListeners();
  }

  redo(): void {
    if (!this.chart) return;
    this.chart.drawings.redo();
    this.notifyToolbarListeners();
  }

  cancelToolAndMode(): boolean {
    if (!this.chart) return false;
    const hadTool = this.chart.drawings.getTool() !== null;
    const hadMode = this.chart.drawings.getMode() !== null;
    if (!hadTool && !hadMode) return false;
    if (hadMode) this.chart.drawings.setMode(null);
    if (hadTool) this.chart.drawings.setTool(null);
    this.notifyToolbarListeners();
    return true;
  }

  selectOverlay(overlayId: string | null): void {
    if (!this.chart) return;
    if (!overlayId) {
      this.chart.drawings.select(null);
      return;
    }
    const drawingId = this.overlayIdToDrawingId.get(overlayId);
    if (drawingId) {
      this.chart.drawings.select([drawingId]);
    }
  }

  getOverlayIdForDrawing(drawingId: string): string | null {
    return this.drawingIdToOverlayId.get(drawingId) ?? null;
  }

  getDrawingIdForOverlay(overlayId: string): string | null {
    return this.overlayIdToDrawingId.get(overlayId) ?? null;
  }

  private loadFullOverlaySet(editable: readonly ChartOverlay[]): void {
    if (!this.chart) return;
    this.drawingIdToOverlayId.clear();
    this.overlayIdToDrawingId.clear();
    this.syncedOverlayMeta.clear();
    this.pendingCreatedDrawingIds.clear();

    const drawings: SerializedDrawing[] = [];
    for (const ov of editable) {
      const serialized = overlayToSerializedDrawing(ov, {
        fallbackEndTs: this.context.fallbackEndTs,
      });
      if (!serialized) continue;
      drawings.push(serialized);
      this.drawingIdToOverlayId.set(serialized.id, ov.overlayId);
      this.overlayIdToDrawingId.set(ov.overlayId, serialized.id);
      this.syncedOverlayMeta.set(ov.overlayId, {
        geometry: ov.geometry,
        source: ov.source,
        title: ov.title,
      });
    }

    this.runWithCoreGuard(() => {
      this.chart?.drawings.fromJSON({ version: 1, drawings });
    });
    this.hasInitialLoad = true;
    this.lastSyncedInstrumentId = this.context.instrumentId;
    this.notifyToolbarListeners();
  }

  private findRebindableParentId(
    ov: ChartOverlay,
    nextById: ReadonlyMap<string, ChartOverlay>,
  ): string | null {
    for (let i = ov.lineage.length - 1; i >= 0; i -= 1) {
      const parentId = ov.lineage[i]!.parentOverlayId;
      if (this.overlayIdToDrawingId.has(parentId) && !nextById.has(parentId)) {
        return parentId;
      }
    }
    return null;
  }

  private runWithCoreGuard(fn: () => void): void {
    this.isSyncingFromCore = true;
    try {
      fn();
    } finally {
      this.isSyncingFromCore = false;
    }
  }

  private notifyToolbarListeners(): void {
    const snap = this.getToolbarState();
    for (const listener of this.toolbarListeners) {
      listener(snap);
    }
  }

  private handleDrawingCreated(drawingId: string): void {
    if (this.isSyncingFromCore || !this.chart) return;
    if (this.drawingIdToOverlayId.has(drawingId)) return;

    const drawing = this.chart.drawings.all().find((d) => d.id === drawingId);
    if (!drawing) return;

    this.commitNewDrawing(drawing);
  }

  private commitNewDrawing(drawing: SerializedDrawing): void {
    const kind = velaTypeToOverlayKind(drawing.type);
    if (!kind) return;

    const geometry = serializedDrawingToOverlayGeometry(drawing, this.context);
    if (!geometry) {
      if (drawing.type === "text") {
        this.pendingCreatedDrawingIds.add(drawing.id);
      }
      return;
    }

    this.pendingCreatedDrawingIds.delete(drawing.id);
    const overlayId = this.generateOverlayId();
    const title =
      drawing.text?.value?.trim() || buildDefaultOverlayTitle(geometry);

    this.drawingIdToOverlayId.set(drawing.id, overlayId);
    this.overlayIdToDrawingId.set(overlayId, drawing.id);
    this.syncedOverlayMeta.set(overlayId, {
      geometry,
      source: "HUMAN",
      title,
    });

    // Apply canonical HUMAN style if the drawing came in with Vela's default style
    const humanStyle = getOverlayDrawingStyle("HUMAN");
    if (this.chart) {
      this.runWithCoreGuard(() => {
        this.chart?.drawings.update(drawing.id, { style: humanStyle });
      });
    }

    const result = this.callbacks.onCreateOverlay?.({
      overlayId,
      kind,
      title,
      geometry,
    });
    if (result && typeof (result as Promise<unknown>).then === "function") {
      void (result as Promise<ChartOverlay | null | void>).then((saved) => {
        if (saved) {
          this.reconcileSavedOverlay(drawing.id, overlayId, saved);
        }
      }).catch(() => {});
    } else if (result) {
      this.reconcileSavedOverlay(drawing.id, overlayId, result as ChartOverlay);
    }
    this.notifyToolbarListeners();
  }

  private handleDrawingEdited(drawingId: string): void {
    if (this.isSyncingFromCore || !this.chart) return;
    const drawing = this.chart.drawings.all().find((d) => d.id === drawingId);
    if (!drawing) return;

    if (this.pendingCreatedDrawingIds.has(drawingId)) {
      this.commitNewDrawing(drawing);
      return;
    }

    const overlayId = this.drawingIdToOverlayId.get(drawingId);
    if (!overlayId) return;

    const prevMeta = this.syncedOverlayMeta.get(overlayId);
    const nextGeometry = serializedDrawingToOverlayGeometry(
      drawing,
      this.context,
      prevMeta?.geometry,
    );
    if (!nextGeometry) return;

    const rawText = drawing.text?.value?.trim();
    const nextTitle =
      drawing.type === "text" && nextGeometry.kind === "annotation"
        ? nextGeometry.text.slice(0, 48)
        : rawText && rawText.length > 0 && rawText !== prevMeta?.title
          ? rawText
          : undefined;

    const geometryUnchanged =
      prevMeta !== undefined &&
      areOverlayGeometriesEquivalent(prevMeta.geometry, nextGeometry);
    if (geometryUnchanged && nextTitle === undefined) {
      return;
    }

    const effectiveTitle = nextTitle ?? prevMeta?.title ?? buildDefaultOverlayTitle(nextGeometry);
    this.syncedOverlayMeta.set(overlayId, {
      geometry: nextGeometry,
      source: prevMeta?.source ?? "HUMAN",
      title: effectiveTitle,
    });

    const result = this.callbacks.onEditOverlayGeometry?.(
      overlayId,
      nextGeometry,
      nextTitle,
    );
    if (result && typeof (result as Promise<unknown>).then === "function") {
      void (result as Promise<ChartOverlay | null | void>).then((saved) => {
        if (saved) {
          this.reconcileSavedOverlay(drawingId, overlayId, saved);
        }
      }).catch(() => {});
    } else if (result) {
      this.reconcileSavedOverlay(drawingId, overlayId, result as ChartOverlay);
    }
    this.notifyToolbarListeners();
  }

  private reconcileSavedOverlay(
    drawingId: string,
    previousOverlayId: string,
    saved: ChartOverlay,
  ): void {
    const prevMeta = this.syncedOverlayMeta.get(previousOverlayId);
    if (saved.overlayId !== previousOverlayId) {
      this.overlayIdToDrawingId.delete(previousOverlayId);
      this.syncedOverlayMeta.delete(previousOverlayId);
      this.overlayIdToDrawingId.set(saved.overlayId, drawingId);
      this.drawingIdToOverlayId.set(drawingId, saved.overlayId);
    }
    this.syncedOverlayMeta.set(saved.overlayId, {
      geometry: saved.geometry,
      source: saved.source,
      title: saved.title,
    });

    if (this.chart && prevMeta && prevMeta.source !== saved.source) {
      const style = getOverlayDrawingStyle(saved.source);
      this.runWithCoreGuard(() => {
        this.chart?.drawings.update(drawingId, { style });
      });
    }
  }

  private handleDrawingRemoved(drawingId: string): void {
    if (this.isSyncingFromCore) return;
    this.pendingCreatedDrawingIds.delete(drawingId);
    const overlayId = this.drawingIdToOverlayId.get(drawingId);
    if (overlayId) {
      this.drawingIdToOverlayId.delete(drawingId);
      this.overlayIdToDrawingId.delete(overlayId);
      this.syncedOverlayMeta.delete(overlayId);
    }
    this.notifyToolbarListeners();
  }

  private handleSelectionChanged(drawingIds: readonly string[]): void {
    if (this.isSyncingFromCore) return;
    const overlayIds: string[] = [];
    for (const dId of drawingIds) {
      const ovId = this.drawingIdToOverlayId.get(dId);
      if (ovId) overlayIds.push(ovId);
    }
    this.callbacks.onSelectionChanged?.(overlayIds);
  }
}

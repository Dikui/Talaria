import {
  isValidOverlayCssColor,
  overlayCaption,
  resolveOverlayBaseColor,
  statusColor,
} from "./overlay-lifecycle.js";
import type {
  DrawingMode,
  DrawingTypeKey,
  SerializedDrawing,
  SnapMode,
  Vela,
} from "@talaria/vela";
import type {
  ChartOverlay,
  ChartOverlayGeometry,
  ChartOverlayKind,
  OutputSource,
} from "@talaria/types";
import { isGhostSetupDrawingId } from "./agent-trajectory.js";
import {
  areOverlayGeometriesEquivalent,
  buildDefaultOverlayTitle,
  getOverlayDrawingStyle,
  isEditableDrawingOverlay,
  overlayToSerializedDrawing,
  resolveOverlayDrawingStyle,
  SEMANTIC_DRAWING_TOOLS,
  serializedDrawingToOverlayGeometry,
  velaTypeToOverlayKind,
  type PersistentDrawingTool,
  type PriceQuantizationSpec,
} from "./overlay-drawing-codec.js";

export interface DrawingBridgeContext extends PriceQuantizationSpec {
  readonly instrumentId: string;
  readonly fallbackEndTs?: number;
  readonly suppressInlineKeyLevelLabels?: boolean;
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
  readonly onDeactivateOverlay?: (
    overlayId: string,
  ) => Promise<ChartOverlay | null | void> | ChartOverlay | null | void;
  readonly onRestoreOverlay?: (
    overlay: ChartOverlay,
  ) => Promise<ChartOverlay | null | void> | ChartOverlay | null | void;
  readonly onProtectedDeleteBlocked?: (overlay: ChartOverlay) => void;
  readonly onSelectionChanged?: (overlayIds: readonly string[]) => void;
}

export interface DrawingToolStateSnapshot {
  readonly supported: boolean;
  readonly activeTool: DrawingTypeKey | null;
  readonly mode: DrawingMode;
  readonly snapMode: SnapMode;
  readonly stayMode: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

function unprefixedTitle(text: string | undefined, overlay?: ChartOverlay) {
  if (!overlay?.lifecycle?.level || !text || overlay.kind === "drawing" || overlay.kind === "annotation") return text;
  const prefix = overlayCaption(overlay, "");
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

interface SyncedOverlayRecord {
  readonly lifecycle?: ChartOverlay["lifecycle"];
  readonly geometry: ChartOverlayGeometry;
  readonly source: OutputSource;
  readonly title: string;
}

const DEFAULT_TOOLBAR_SNAPSHOT: DrawingToolStateSnapshot = {
  supported: false,
  activeTool: null,
  mode: null,
  snapMode: "off",
  stayMode: false,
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
  private readonly knownOverlayByDrawingId = new Map<string, ChartOverlay>();
  private readonly syncedOverlayMeta = new Map<string, SyncedOverlayRecord>();
  private readonly pendingCreatedDrawingIds = new Set<string>();
  private ghostDrawingId: string | null = null;
  private readonly toolbarListeners = new Set<(state: DrawingToolStateSnapshot) => void>();

  private selectedDrawingIds: string[] = [];
  private mutationQueue: Promise<void> = Promise.resolve();
  private pendingMutationCount = 0;
  private lastSyncedInstrumentId: string | null = null;
  private hasInitialLoad = false;
  private isSyncingFromCore = false;
  private readOnly = false;
  private desiredSelectedOverlayIds: string[] = [];
  private locale: "zh-CN" | "en" = "en";

  setLocale(locale: "zh-CN" | "en"): void {
    this.locale = locale;
  }
  private lastAppliedDrawingSelection: string[] = [];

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

  setReadOnly(readOnly: boolean): void {
    if (this.readOnly === readOnly) return;
    this.readOnly = readOnly;
    if (readOnly) {
      this.cancelToolAndMode();
      this.selectedDrawingIds = [];
      this.desiredSelectedOverlayIds = [];
      this.lastAppliedDrawingSelection = [];
      if (this.chart) {
        this.runWithCoreGuard(() => {
          this.chart?.drawings.select(null);
        });
      }
    }
    this.notifyToolbarListeners();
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
      chart.on("drawing:stay", () => this.notifyToolbarListeners()),
      chart.on("drawing:history", ({ action }) => this.handleDrawingHistory(action)),
      chart.on("drawing:replaced", () => this.notifyToolbarListeners()),
    );

    this.ensureHumanToolDefaults();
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
    this.knownOverlayByDrawingId.clear();
    this.syncedOverlayMeta.clear();
    this.pendingCreatedDrawingIds.clear();
    this.selectedDrawingIds = [];
    this.desiredSelectedOverlayIds = [];
    this.lastAppliedDrawingSelection = [];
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
    this.knownOverlayByDrawingId.clear();
    this.syncedOverlayMeta.clear();
    this.pendingCreatedDrawingIds.clear();
    this.selectedDrawingIds = [];
    this.desiredSelectedOverlayIds = [];
    this.lastAppliedDrawingSelection = [];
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

  /** A new bar changes the projected right edge even when the persisted zone is unchanged. */
  syncFallbackEndTs(next: number | undefined): void {
    const previous = this.context.fallbackEndTs;
    if (previous === next) return;
    this.context = { ...this.context, fallbackEndTs: next };
    if (!this.chart) return;
    const ids = new Set<string>();
    for (const [id, overlay] of this.knownOverlayByDrawingId) {
      if (overlay.geometry.kind === "zone" && overlay.geometry.endTs === undefined) ids.add(id);
    }
    if (ids.size) this.chart.drawings.syncBoxEndTimes(ids, previous, next);
  }

  syncSnapshotDrawings(overlays: readonly ChartOverlay[], context: DrawingBridgeContext): void {
    this.context = context;
    this.setReadOnly(true);
    this.loadFullOverlaySet(overlays, true);
    // Force the next live sync to replace the locked snapshot copies.
    this.hasInitialLoad = false;
  }

  syncOverlays(overlays: readonly ChartOverlay[], context: DrawingBridgeContext): void {
    const prevInstrumentId = this.context.instrumentId;
    if (prevInstrumentId === context.instrumentId) this.syncFallbackEndTs(context.fallbackEndTs);
    this.context = context;
    if (!this.chart) return;

    if (
      prevInstrumentId !== context.instrumentId ||
      this.lastSyncedInstrumentId !== context.instrumentId
    ) {
      this.onInstrumentChanged(context.instrumentId);
    }

    // Never overwrite in-flight optimistic/undo/redo canvas state with stale pre-mutation overlays
    if (this.hasInitialLoad && this.pendingMutationCount > 0) {
      return;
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

    let reboundSelectionChanged = false;
    let didMutateDrawings = false;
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
        this.knownOverlayByDrawingId.set(drawingId, ov);
        const selIdx = this.desiredSelectedOverlayIds.indexOf(matchedParentId);
        if (selIdx >= 0) {
          this.desiredSelectedOverlayIds[selIdx] = ov.overlayId;
          reboundSelectionChanged = true;
        }

        const serialized = overlayToSerializedDrawing(ov, this.toDrawingOptions(drawingId));
        if (serialized) {
          this.chart.drawings.update(drawingId, {
            anchors: serialized.anchors,
            style: serialized.style,
            ...(serialized.text ? { text: serialized.text } : {}),
            ...(serialized.props !== undefined ? { props: serialized.props } : {}),
          });
          didMutateDrawings = true;
          this.syncedOverlayMeta.set(ov.overlayId, {
            geometry: ov.geometry,
            source: ov.source,
            title: ov.title,
            lifecycle: ov.lifecycle,
          });
        }
      }

      // 2. Remove drawings whose overlays are no longer active/present
      for (const [overlayId, drawingId] of Array.from(this.overlayIdToDrawingId.entries())) {
        if (!nextById.has(overlayId)) {
          this.chart.drawings.remove(drawingId);
          didMutateDrawings = true;
          this.overlayIdToDrawingId.delete(overlayId);
          this.drawingIdToOverlayId.delete(drawingId);
          this.syncedOverlayMeta.delete(overlayId);
        }
      }

      // 3. Add newly created overlays or update only overlays whose geometry/source/title changed
      for (const ov of editable) {
        const existingDrawingId = this.overlayIdToDrawingId.get(ov.overlayId);
        if (!existingDrawingId) {
          const serialized = overlayToSerializedDrawing(ov, this.toDrawingOptions());
          if (!serialized) continue;

          if (this.chart.drawings.supported) {
            const added = this.chart.drawings.add(serialized.type, {
              paneId: serialized.paneId,
              anchors: serialized.anchors,
              style: serialized.style,
              ...(serialized.text ? { text: serialized.text } : {}),
              ...(serialized.props ? { props: serialized.props } : {}),
            });
            didMutateDrawings = true;
            if (added) {
              this.overlayIdToDrawingId.set(ov.overlayId, added.id);
              this.drawingIdToOverlayId.set(added.id, ov.overlayId);
              this.knownOverlayByDrawingId.set(added.id, ov);
              this.syncedOverlayMeta.set(ov.overlayId, {
                geometry: ov.geometry,
                source: ov.source,
                title: ov.title,
                lifecycle: ov.lifecycle,
              });
            }
          } else {
            this.loadFullOverlaySet(editable);
            return;
          }
          continue;
        }

        this.knownOverlayByDrawingId.set(existingDrawingId, ov);
        const prevMeta = this.syncedOverlayMeta.get(ov.overlayId);
        const unchanged =
          prevMeta !== undefined &&
          prevMeta.source === ov.source &&
          prevMeta.title === ov.title &&
          prevMeta.lifecycle?.level === ov.lifecycle?.level &&
          prevMeta.lifecycle?.status === ov.lifecycle?.status &&
          prevMeta.lifecycle?.tone === ov.lifecycle?.tone &&
          prevMeta.lifecycle?.color === ov.lifecycle?.color &&
          prevMeta.lifecycle?.role === ov.lifecycle?.role &&
          JSON.stringify(prevMeta.lifecycle?.invalidation ?? null) ===
            JSON.stringify(ov.lifecycle?.invalidation ?? null) &&
          areOverlayGeometriesEquivalent(prevMeta.geometry, ov.geometry);
        if (unchanged) {
          continue;
        }

        const serialized = overlayToSerializedDrawing(ov, this.toDrawingOptions(existingDrawingId));
        if (!serialized) continue;

        this.chart.drawings.update(existingDrawingId, {
          anchors: serialized.anchors,
          style: serialized.style,
          ...(serialized.text ? { text: serialized.text } : {}),
          ...(serialized.props !== undefined ? { props: serialized.props } : {}),
        });
        didMutateDrawings = true;
        this.syncedOverlayMeta.set(ov.overlayId, {
          geometry: ov.geometry,
          source: ov.source,
          title: ov.title,
          lifecycle: ov.lifecycle,
        });
      }
      this.applyDesiredSelectionInGuard(true);
    });

    if (didMutateDrawings) {
      this.ensureHumanToolDefaults();
      this.notifyToolbarListeners();
    }
    if (reboundSelectionChanged) {
      this.callbacks.onSelectionChanged?.([...this.desiredSelectedOverlayIds]);
    }
  }

  getToolbarState(): DrawingToolStateSnapshot {
    if (!this.chart || this.readOnly) {
      return DEFAULT_TOOLBAR_SNAPSHOT;
    }
    return {
      supported: this.chart.drawings.supported,
      activeTool: this.chart.drawings.getTool(),
      mode: this.chart.drawings.getMode(),
      snapMode: this.chart.drawings.getSnapMode(),
      stayMode: this.chart.drawings.getStayMode?.() ?? false,
      canUndo: this.chart.drawings.canUndo(),
      canRedo: this.chart.drawings.canRedo(),
    };
  }

  subscribeToolbarState(listener: (state: DrawingToolStateSnapshot) => void): () => void {
    this.toolbarListeners.add(listener);
    listener(this.getToolbarState());
    return () => {
      this.toolbarListeners.delete(listener);
    };
  }

  setTool(tool: PersistentDrawingTool | null): void {
    if (!this.chart || this.readOnly) return;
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
      this.ensureHumanToolDefaults();
      this.chart.drawings.setTool(tool);
    }
    this.notifyToolbarListeners();
  }

  toggleMeasure(): void {
    this.toggleMode("measure");
  }

  toggleEraser(): void {
    this.toggleMode("eraser");
  }

  private toggleMode(target: Exclude<DrawingMode, null>): void {
    if (!this.chart || this.readOnly) return;
    const next: DrawingMode = this.chart.drawings.getMode() === target ? null : target;
    if (next !== null && this.chart.drawings.getTool() !== null) {
      this.chart.drawings.setTool(null);
    }
    this.chart.drawings.setMode(next);
    this.notifyToolbarListeners();
  }

  cycleSnapMode(): void {
    if (!this.chart || this.readOnly) return;
    const cur = this.chart.drawings.getSnapMode();
    const next: SnapMode = cur === "off" ? "weak" : cur === "weak" ? "strong" : "off";
    this.chart.drawings.setSnapMode(next);
    this.notifyToolbarListeners();
  }

  setSnapMode(mode: SnapMode): void {
    if (!this.chart || this.readOnly) return;
    this.chart.drawings.setSnapMode(mode);
    this.notifyToolbarListeners();
  }

  toggleStayMode(): void {
    if (!this.chart || this.readOnly || !this.chart.drawings.setStayMode) return;
    const next = !(this.chart.drawings.getStayMode?.() ?? false);
    this.chart.drawings.setStayMode(next);
    this.notifyToolbarListeners();
  }

  undo(): void {
    if (!this.chart || this.readOnly) return;
    this.chart.drawings.undo();
    this.notifyToolbarListeners();
  }

  redo(): void {
    if (!this.chart || this.readOnly) return;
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

  /**
   * Attempts to delete the currently selected drawing(s).
   * Intercepts `SCRIPT` overlays before Vela removes them, triggers `onProtectedDeleteBlocked`,
   * and returns `true` when the key press was handled.
   */
  tryDeleteSelected(): boolean {
    if (!this.chart || this.readOnly || this.selectedDrawingIds.length === 0) {
      return false;
    }

    const protectedOverlays: ChartOverlay[] = [];
    const deletableIds: string[] = [];

    for (const drawingId of this.selectedDrawingIds) {
      const known = this.knownOverlayByDrawingId.get(drawingId);
      if (known?.source === "SCRIPT") {
        protectedOverlays.push(known);
      } else {
        deletableIds.push(drawingId);
      }
    }

    if (protectedOverlays.length > 0) {
      this.callbacks.onProtectedDeleteBlocked?.(protectedOverlays[0]!);
      if (deletableIds.length === 0) {
        return true;
      }
    }

    if (deletableIds.length > 0) {
      this.chart.drawings.removeMany(deletableIds);
      return true;
    }
    return false;
  }

  selectOverlay(overlayId: string | null): void {
    this.syncSelection(overlayId ? [overlayId] : []);
  }

  syncSelection(overlayIds: readonly string[]): void {
    this.desiredSelectedOverlayIds = [...overlayIds];
    if (!this.chart) return;
    this.runWithCoreGuard(() => {
      this.applyDesiredSelectionInGuard(false);
    });
  }

  private applyDesiredSelectionInGuard(forceReapply: boolean): void {
    if (!this.chart || !this.chart.drawings.supported) return;
    const drawingIds: string[] = [];
    for (const ovId of this.desiredSelectedOverlayIds) {
      const drawingId = this.overlayIdToDrawingId.get(ovId);
      if (drawingId && !drawingIds.includes(drawingId)) {
        drawingIds.push(drawingId);
      }
    }
    const unchanged =
      !forceReapply &&
      drawingIds.length === this.lastAppliedDrawingSelection.length &&
      drawingIds.every((id, idx) => id === this.lastAppliedDrawingSelection[idx]);
    if (unchanged) {
      return;
    }
    if (forceReapply && drawingIds.length === 0 && this.lastAppliedDrawingSelection.length === 0) {
      return;
    }
    this.lastAppliedDrawingSelection = drawingIds;
    this.chart.drawings.select(drawingIds.length > 0 ? drawingIds : null);
  }

  getOverlayIdForDrawing(drawingId: string): string | null {
    return this.drawingIdToOverlayId.get(drawingId) ?? null;
  }

  getDrawingIdForOverlay(overlayId: string): string | null {
    return this.overlayIdToDrawingId.get(overlayId) ?? null;
  }

  getPendingMutations(): Promise<void> {
    return this.mutationQueue;
  }

  private enqueueMutation(task: () => Promise<void> | void): void {
    this.pendingMutationCount += 1;
    this.mutationQueue = this.mutationQueue
      .then(() => task())
      .catch(() => {
        // Errors are surfaced by App runMutation/errorBanner
      })
      .finally(() => {
        this.pendingMutationCount = Math.max(0, this.pendingMutationCount - 1);
      });
  }

  private ensureHumanToolDefaults(): void {
    if (!this.chart || !this.chart.drawings.supported) return;
    const humanStyle = getOverlayDrawingStyle("HUMAN");
    const defaultsMap: Record<string, { readonly style: typeof humanStyle }> = {};
    for (const tool of SEMANTIC_DRAWING_TOOLS) {
      defaultsMap[tool] = { style: humanStyle };
    }
    this.chart.drawings.setToolDefaults?.(defaultsMap);
  }

  private toDrawingOptions(drawingId?: string) {
    return {
      ...(drawingId !== undefined ? { drawingId } : {}),
      ...(this.context.fallbackEndTs !== undefined
        ? { fallbackEndTs: this.context.fallbackEndTs }
        : {}),
      ...(this.context.suppressInlineKeyLevelLabels
        ? { suppressInlineKeyLevelLabel: true }
        : {}),
    };
  }

  private loadFullOverlaySet(editable: readonly ChartOverlay[], locked = false): void {
    if (!this.chart) return;
    this.drawingIdToOverlayId.clear();
    this.overlayIdToDrawingId.clear();
    this.knownOverlayByDrawingId.clear();
    this.syncedOverlayMeta.clear();
    this.pendingCreatedDrawingIds.clear();
    this.selectedDrawingIds = [];

    const drawings: SerializedDrawing[] = [];
    for (const ov of editable) {
      const serialized = overlayToSerializedDrawing(ov, this.toDrawingOptions());
      if (!serialized) continue;
      drawings.push(locked ? { ...serialized, locked: true } : serialized);
      this.drawingIdToOverlayId.set(serialized.id, ov.overlayId);
      this.overlayIdToDrawingId.set(ov.overlayId, serialized.id);
      this.knownOverlayByDrawingId.set(serialized.id, ov);
      this.syncedOverlayMeta.set(ov.overlayId, {
        geometry: ov.geometry,
        source: ov.source,
        title: ov.title,
        lifecycle: ov.lifecycle,
      });
    }

    this.runWithCoreGuard(() => {
      this.chart?.drawings.fromJSON({ version: 1, drawings });
      this.applyDesiredSelectionInGuard(true);
    });
    this.ensureHumanToolDefaults();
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

  private restoreProtectedDrawing(overlay: ChartOverlay): void {
    if (!this.chart) return;
    const serialized = overlayToSerializedDrawing(overlay, this.toDrawingOptions());
    if (!serialized) return;

    this.runWithCoreGuard(() => {
      if (!this.chart) return;
      if (this.chart.drawings.supported) {
        const added = this.chart.drawings.add(serialized.type, {
          paneId: serialized.paneId,
          anchors: serialized.anchors,
          style: serialized.style,
          ...(serialized.text ? { text: serialized.text } : {}),
          ...(serialized.props ? { props: serialized.props } : {}),
        });
        if (added) {
          this.drawingIdToOverlayId.set(added.id, overlay.overlayId);
          this.overlayIdToDrawingId.set(overlay.overlayId, added.id);
          this.knownOverlayByDrawingId.set(added.id, overlay);
          this.syncedOverlayMeta.set(overlay.overlayId, {
            geometry: overlay.geometry,
            source: overlay.source,
            title: overlay.title,
          });
        }
      } else {
        const current = this.chart.drawings.all();
        const restoredDocs = [...current, serialized];
        this.chart.drawings.fromJSON({ version: 1, drawings: restoredDocs });
        this.drawingIdToOverlayId.set(serialized.id, overlay.overlayId);
        this.overlayIdToDrawingId.set(overlay.overlayId, serialized.id);
        this.knownOverlayByDrawingId.set(serialized.id, overlay);
        this.syncedOverlayMeta.set(overlay.overlayId, {
          geometry: overlay.geometry,
          source: overlay.source,
          title: overlay.title,
        });
      }
    });
    this.ensureHumanToolDefaults();
  }

  private isIgnoredGhostDrawingId(drawingId: string): boolean {
    return (
      isGhostSetupDrawingId(drawingId) ||
      (this.ghostDrawingId !== null && drawingId === this.ghostDrawingId)
    );
  }

  /**
   * Renders or clears a temporary read-only ghost `PositionTool` drawing without
   * persisting it to Gateway / SQLite or polluting undo/redo history.
   */
  setGhostSetupDrawing(drawing: SerializedDrawing | null): string | null {
    if (!this.chart) {
      this.ghostDrawingId = null;
      return null;
    }
    const prevId = this.ghostDrawingId;
    this.ghostDrawingId = null;
    let addedId: string | null = null;
    this.runWithCoreGuard(() => {
      if (prevId) {
        try {
          this.chart?.drawings.remove(prevId);
        } catch {
          // Ignore if already cleared
        }
      }
      if (!drawing || !this.chart) return;
      try {
        const result = this.chart.drawings.add(drawing.type, {
          paneId: drawing.paneId,
          anchors: drawing.anchors,
          style: drawing.style,
          ...(drawing.text ? { text: drawing.text } : {}),
          ...(drawing.props !== undefined ? { props: drawing.props } : {}),
        });
        const id =
          result && typeof result === "object" && typeof result.id === "string" && result.id.length > 0
            ? result.id
            : typeof result === "string" && (result as string).length > 0
              ? (result as string)
              : null;
        if (id) {
          addedId = id;
          this.chart.drawings.update(id, { locked: true });
        }
      } catch {
        addedId = null;
      }
    });
    this.ghostDrawingId = addedId;
    return addedId;
  }

  private handleDrawingCreated(drawingId: string): void {
    if (this.isSyncingFromCore || this.readOnly || !this.chart) return;
    if (this.isIgnoredGhostDrawingId(drawingId)) return;
    if (this.drawingIdToOverlayId.has(drawingId)) return;

    const drawing = this.chart.drawings.all().find((d) => d.id === drawingId);
    if (!drawing) return;

    this.commitNewDrawing(drawing);
  }

  private commitNewDrawing(drawing: SerializedDrawing): void {
    const kind = velaTypeToOverlayKind(drawing.type);
    if (!kind) return;

    const spec: PriceQuantizationSpec =
      this.chart?.renderer?.get?.("logScale") === true
        ? { ...this.context, priceScaleMode: "log" }
        : this.context;
    const geometry = serializedDrawingToOverlayGeometry(drawing, spec);
    if (!geometry) {
      if (drawing.type === "text") {
        this.pendingCreatedDrawingIds.add(drawing.id);
      }
      return;
    }

    this.pendingCreatedDrawingIds.delete(drawing.id);
    const overlayId = this.generateOverlayId();
    const rawTitle = drawing.text?.value?.trim();
    const title =
      rawTitle && rawTitle.length > 0
        ? rawTitle.slice(0, 48)
        : buildDefaultOverlayTitle(geometry, this.locale);
    const nowTs = Date.now();
    const optimisticOverlay: ChartOverlay = {
      overlayId,
      instrumentId: this.context.instrumentId,
      kind,
      source: "HUMAN",
      title,
      geometry,
      lineage: [],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    };

    this.drawingIdToOverlayId.set(drawing.id, overlayId);
    this.overlayIdToDrawingId.set(overlayId, drawing.id);
    this.knownOverlayByDrawingId.set(drawing.id, optimisticOverlay);
    this.syncedOverlayMeta.set(overlayId, {
      geometry,
      source: "HUMAN",
      title,
    });

    if (kind !== "drawing") {
      const humanStyle = resolveOverlayDrawingStyle(optimisticOverlay);
      const needsStyleUpdate =
        drawing.style.lineColor !== humanStyle.lineColor ||
        drawing.style.lineWidth !== humanStyle.lineWidth ||
        drawing.style.lineStyle !== humanStyle.lineStyle ||
        drawing.style.fillColor !== humanStyle.fillColor;
      if (this.chart && needsStyleUpdate) {
        this.runWithCoreGuard(() => {
          this.chart?.drawings.update(drawing.id, { style: humanStyle });
        });
      }
    }

    this.enqueueMutation(async () => {
      const saved = await this.callbacks.onCreateOverlay?.({
        overlayId,
        kind,
        title,
        geometry,
      });
      if (saved) {
        this.reconcileSavedOverlay(drawing.id, overlayId, saved);
      }
    });
    this.notifyToolbarListeners();
  }

  private handleDrawingEdited(drawingId: string): void {
    if (this.isSyncingFromCore || this.readOnly || !this.chart) return;
    if (this.isIgnoredGhostDrawingId(drawingId)) return;
    const drawing = this.chart.drawings.all().find((d) => d.id === drawingId);
    if (!drawing) return;

    if (this.pendingCreatedDrawingIds.has(drawingId)) {
      this.commitNewDrawing(drawing);
      return;
    }

    const overlayId = this.drawingIdToOverlayId.get(drawingId);
    if (!overlayId) return;

    const prevMeta = this.syncedOverlayMeta.get(overlayId);
    const rawNextGeometry = serializedDrawingToOverlayGeometry(
      drawing,
      this.context,
      prevMeta?.geometry,
    );
    if (!rawNextGeometry) return;

    const known = this.knownOverlayByDrawingId.get(drawingId);
    let nextGeometry = rawNextGeometry;
    if (
      rawNextGeometry.kind !== "drawing" &&
      known &&
      isValidOverlayCssColor(drawing.style?.lineColor)
    ) {
      const nextColor = drawing.style.lineColor.trim();
      const prevBase = resolveOverlayBaseColor(known);
      const prevRendered = statusColor(known, prevBase);
      if (
        nextColor.toLowerCase() !== prevBase.toLowerCase() &&
        nextColor.toLowerCase() !== prevRendered.toLowerCase()
      ) {
        nextGeometry = { ...rawNextGeometry, color: nextColor };
      }
    }

    const rawText = unprefixedTitle(drawing.text?.value?.trim(), known);
    const nextTitle =
      drawing.type === "text" && nextGeometry.kind === "annotation"
        ? nextGeometry.text.slice(0, 48)
        : rawText && rawText.length > 0 && rawText !== prevMeta?.title
          ? rawText.slice(0, 48)
          : undefined;

    const geometryUnchanged =
      prevMeta !== undefined &&
      areOverlayGeometriesEquivalent(prevMeta.geometry, nextGeometry);
    if (geometryUnchanged && nextTitle === undefined) {
      return;
    }

    const effectiveTitle =
      nextTitle ?? prevMeta?.title ?? buildDefaultOverlayTitle(nextGeometry, this.locale);
    if (known) {
      this.knownOverlayByDrawingId.set(drawingId, {
        ...known,
        title: effectiveTitle,
        geometry: nextGeometry,
      });
    }
    this.syncedOverlayMeta.set(overlayId, {
      geometry: nextGeometry,
      source: prevMeta?.source ?? "HUMAN",
      title: effectiveTitle,
    });

    this.enqueueMutation(async () => {
      const saved = await this.callbacks.onEditOverlayGeometry?.(
        overlayId,
        nextGeometry,
        nextTitle,
      );
      if (saved) {
        this.reconcileSavedOverlay(drawingId, overlayId, saved);
      }
    });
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
    this.knownOverlayByDrawingId.set(drawingId, saved);
    this.syncedOverlayMeta.set(saved.overlayId, {
      geometry: saved.geometry,
      source: saved.source,
      title: saved.title,
      lifecycle: saved.lifecycle,
    });

    if (this.chart && prevMeta && prevMeta.source !== saved.source) {
      const style =
        overlayToSerializedDrawing(saved, this.toDrawingOptions(drawingId))?.style ??
        resolveOverlayDrawingStyle(saved);
      this.runWithCoreGuard(() => {
        this.chart?.drawings.update(drawingId, { style });
      });
    }
  }

  private handleDrawingRemoved(drawingId: string): void {
    if (this.isSyncingFromCore || this.readOnly) return;
    if (this.isIgnoredGhostDrawingId(drawingId)) return;
    if (this.pendingCreatedDrawingIds.has(drawingId)) {
      this.pendingCreatedDrawingIds.delete(drawingId);
      this.notifyToolbarListeners();
      return;
    }

    const overlayId = this.drawingIdToOverlayId.get(drawingId);
    const known = this.knownOverlayByDrawingId.get(drawingId);
    if (!overlayId || !known) {
      this.notifyToolbarListeners();
      return;
    }

    this.drawingIdToOverlayId.delete(drawingId);
    this.overlayIdToDrawingId.delete(overlayId);
    this.syncedOverlayMeta.delete(overlayId);

    if (known.source === "SCRIPT") {
      this.callbacks.onProtectedDeleteBlocked?.(known);
      this.restoreProtectedDrawing(known);
      this.notifyToolbarListeners();
      return;
    }

    this.knownOverlayByDrawingId.set(drawingId, { ...known, active: false });
    this.enqueueMutation(async () => {
      await this.callbacks.onDeactivateOverlay?.(overlayId);
    });
    this.notifyToolbarListeners();
  }

  private handleDrawingHistory(action: "undo" | "redo"): void {
    if (this.isSyncingFromCore || this.readOnly || !this.chart) return;

    // Step past internal style-sync snapshot if undo/redo only changed style without altering overlays or geometries
    if (action === "undo" && this.chart.drawings.canUndo() && this.isEquivalentToSyncedSnapshot()) {
      this.runWithCoreGuard(() => {
        this.chart?.drawings.undo();
      });
    } else if (action === "redo" && this.chart.drawings.canRedo() && this.isEquivalentToSyncedSnapshot()) {
      this.runWithCoreGuard(() => {
        this.chart?.drawings.redo();
      });
    }

    const currentDrawings = this.chart.drawings.all();
    const presentOverlayIds = new Set<string>();

    for (const drawing of currentDrawings) {
      if (this.isIgnoredGhostDrawingId(drawing.id)) continue;
      const known = this.knownOverlayByDrawingId.get(drawing.id);
      if (!known) {
        this.commitNewDrawing(drawing);
        const mappedId = this.drawingIdToOverlayId.get(drawing.id);
        if (mappedId) presentOverlayIds.add(mappedId);
        continue;
      }

      presentOverlayIds.add(known.overlayId);
      const prevMeta = this.syncedOverlayMeta.get(known.overlayId);
      const nextGeometry = serializedDrawingToOverlayGeometry(
        drawing,
        this.context,
        prevMeta?.geometry ?? known.geometry,
      );
      if (!nextGeometry) continue;

      const rawText = unprefixedTitle(drawing.text?.value?.trim(), known);
      const nextTitle =
        drawing.type === "text" && nextGeometry.kind === "annotation"
          ? nextGeometry.text.slice(0, 48)
          : rawText && rawText.length > 0
            ? rawText
            : (prevMeta?.title ?? known.title);

      if (!prevMeta) {
        // Restored via Undo of a delete, or Redo of a create
        this.drawingIdToOverlayId.set(drawing.id, known.overlayId);
        this.overlayIdToDrawingId.set(known.overlayId, drawing.id);
        const restoredOverlay: ChartOverlay = {
          ...known,
          title: nextTitle,
          geometry: nextGeometry,
          active: true,
          updatedTs: Date.now(),
        };
        this.knownOverlayByDrawingId.set(drawing.id, restoredOverlay);
        this.syncedOverlayMeta.set(known.overlayId, {
          geometry: nextGeometry,
          source: known.source,
          title: nextTitle,
        });
        this.enqueueMutation(async () => {
          const saved = await this.callbacks.onRestoreOverlay?.(restoredOverlay);
          if (saved) {
            this.reconcileSavedOverlay(drawing.id, known.overlayId, saved);
          }
        });
      } else if (
        !areOverlayGeometriesEquivalent(prevMeta.geometry, nextGeometry) ||
        nextTitle !== prevMeta.title
      ) {
        const updatedOverlay: ChartOverlay = {
          ...known,
          title: nextTitle,
          geometry: nextGeometry,
          updatedTs: Date.now(),
        };
        this.knownOverlayByDrawingId.set(drawing.id, updatedOverlay);
        this.syncedOverlayMeta.set(known.overlayId, {
          geometry: nextGeometry,
          source: prevMeta.source,
          title: nextTitle,
        });
        const titleArg = nextTitle !== prevMeta.title ? nextTitle : undefined;
        this.enqueueMutation(async () => {
          const saved = await this.callbacks.onEditOverlayGeometry?.(
            known.overlayId,
            nextGeometry,
            titleArg,
          );
          if (saved) {
            this.reconcileSavedOverlay(drawing.id, known.overlayId, saved);
          }
        });
      }
    }

    // Overlays active in syncedOverlayMeta that are no longer in Vela after undo/redo
    for (const [overlayId, prevMeta] of Array.from(this.syncedOverlayMeta.entries())) {
      if (presentOverlayIds.has(overlayId)) continue;

      const drawingId = this.overlayIdToDrawingId.get(overlayId);
      const known = drawingId ? this.knownOverlayByDrawingId.get(drawingId) : undefined;

      this.syncedOverlayMeta.delete(overlayId);
      this.overlayIdToDrawingId.delete(overlayId);
      if (drawingId) {
        this.drawingIdToOverlayId.delete(drawingId);
      }

      if (prevMeta.source === "SCRIPT" && known) {
        this.callbacks.onProtectedDeleteBlocked?.(known);
        this.restoreProtectedDrawing(known);
        continue;
      }

      if (drawingId && known) {
        this.knownOverlayByDrawingId.set(drawingId, { ...known, active: false });
      }
      this.enqueueMutation(async () => {
        await this.callbacks.onDeactivateOverlay?.(overlayId);
      });
    }

    this.notifyToolbarListeners();
  }

  private isEquivalentToSyncedSnapshot(): boolean {
    if (!this.chart) return false;
    const drawings = this.chart.drawings.all();
    if (drawings.length !== this.syncedOverlayMeta.size) return false;

    for (const d of drawings) {
      const known = this.knownOverlayByDrawingId.get(d.id);
      if (!known) return false;
      const meta = this.syncedOverlayMeta.get(known.overlayId);
      if (!meta) return false;
      const geom = serializedDrawingToOverlayGeometry(d, this.context, meta.geometry);
      if (!geom || !areOverlayGeometriesEquivalent(geom, meta.geometry)) {
        return false;
      }
    }
    return true;
  }

  private handleSelectionChanged(drawingIds: readonly string[]): void {
    const nonGhostIds = drawingIds.filter((id) => !this.isIgnoredGhostDrawingId(id));
    this.selectedDrawingIds = nonGhostIds;
    if (this.isSyncingFromCore || this.readOnly) return;
    const overlayIds: string[] = [];
    for (const dId of nonGhostIds) {
      const ovId = this.drawingIdToOverlayId.get(dId);
      if (ovId) overlayIds.push(ovId);
    }
    this.desiredSelectedOverlayIds = overlayIds;
    this.lastAppliedDrawingSelection = nonGhostIds;
    this.callbacks.onSelectionChanged?.(overlayIds);
  }
}

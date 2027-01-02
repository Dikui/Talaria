import type { OutputSource } from "@talaria/types";

export interface AnnotationLabelItem {
  readonly overlayId: string;
  readonly title: string;
  readonly price: string;
  readonly source: OutputSource;
  readonly color: string;
  readonly sourceColor?: string;
  readonly screenY: number;
  readonly selected?: boolean;
}

export interface AvoidRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface AnnotationLabelLayoutInput {
  readonly items: readonly AnnotationLabelItem[];
  readonly width: number;
  readonly pricePaneTop: number;
  readonly pricePaneHeight: number;
  readonly volumeHeight?: number;
  readonly lastPriceChipTop?: number | null;
  readonly lastPriceChipBottom?: number | null;
  readonly lastBarX?: number | null;
  readonly legendAvoidRect?: AvoidRect | null;
  readonly labelHeight?: number;
  readonly labelGap?: number;
  readonly rightInsetPx?: number;
  readonly maxTitleChars?: number;
}

export interface AnnotationLabelCluster {
  readonly clusterId: string;
  readonly anchorY: number;
  readonly y: number;
  readonly rightInsetPx: number;
  readonly maxWidthPx: number;
  readonly primary: AnnotationLabelItem;
  readonly displayTitle: string;
  readonly overflowCount: number;
  readonly items: readonly AnnotationLabelItem[];
  readonly selected: boolean;
  readonly clampedFromVolume: boolean;
  readonly shiftedForObstacle: boolean;
}

const DEFAULT_LABEL_HEIGHT = 20;
const DEFAULT_LABEL_GAP = 2;
const DEFAULT_RIGHT_INSET = 6;
const PANE_EDGE_PAD = 4;
const PRICE_CHIP_PAD = 3;
const LEGEND_PAD = 4;
const LAST_BAR_PAD = 8;

const SOURCE_PRIORITY: Readonly<Record<OutputSource, number>> = {
  HUMAN: 3,
  AI: 2,
  SCRIPT: 1,
};

function compareItems(a: AnnotationLabelItem, b: AnnotationLabelItem): number {
  if (a.screenY !== b.screenY) return a.screenY - b.screenY;
  const selDiff = Number(Boolean(b.selected)) - Number(Boolean(a.selected));
  if (selDiff !== 0) return selDiff;
  const srcDiff = SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source];
  if (srcDiff !== 0) return srcDiff;
  return a.overlayId.localeCompare(b.overlayId);
}

function pickPrimary(members: readonly AnnotationLabelItem[]): AnnotationLabelItem {
  let best = members[0]!;
  for (let i = 1; i < members.length; i += 1) {
    const candidate = members[i]!;
    const candSel = Boolean(candidate.selected);
    const bestSel = Boolean(best.selected);
    if (candSel && !bestSel) {
      best = candidate;
      continue;
    }
    if (candSel === bestSel) {
      if (SOURCE_PRIORITY[candidate.source] > SOURCE_PRIORITY[best.source]) {
        best = candidate;
      }
    }
  }
  return best;
}

/**
 * Truncates an annotation label to at most `maxChars` code points, appending `…` when shortened.
 * Callers must keep the original untruncated title for tooltips and expanded cluster menus.
 */
export function truncateAnnotationTitle(title: string, maxChars: number): string {
  const limit = Math.max(4, Math.floor(maxChars));
  const chars = Array.from(title);
  if (chars.length <= limit) return title;
  return `${chars.slice(0, limit - 1).join("")}…`;
}

function overlapsRange(y: number, height: number, bandTop: number, bandBottom: number): boolean {
  return y + height > bandTop && y < bandBottom;
}

function resolveWidthBudget(input: AnnotationLabelLayoutInput): {
  maxWidthPx: number;
  maxTitleChars: number;
  rightInsetPx: number;
} {
  const rightInsetPx = Math.max(0, input.rightInsetPx ?? DEFAULT_RIGHT_INSET);
  const isNarrow = input.width < 900;
  const rightWhitespace =
    typeof input.lastBarX === "number" && Number.isFinite(input.lastBarX)
      ? input.width - input.lastBarX - rightInsetPx
      : null;
  const tightRightEdge = rightWhitespace !== null && rightWhitespace < 140;

  let maxWidthPx = isNarrow ? Math.min(180, Math.max(108, input.width * 0.34)) : 232;
  if (tightRightEdge) {
    maxWidthPx = Math.min(maxWidthPx, Math.max(108, Math.min(168, input.width * 0.28)));
  } else if (rightWhitespace !== null && rightWhitespace >= 140 && rightWhitespace < maxWidthPx) {
    maxWidthPx = Math.max(120, Math.floor(rightWhitespace - LAST_BAR_PAD));
  }

  const defaultChars = tightRightEdge ? 14 : isNarrow ? 16 : 24;
  const maxTitleChars = input.maxTitleChars ?? defaultChars;
  return {
    maxWidthPx: Math.max(88, Math.min(maxWidthPx, Math.max(88, input.width - rightInsetPx - 8))),
    maxTitleChars,
    rightInsetPx,
  };
}

/**
 * Computes non-overlapping, obstacle-aware screen-space clusters for horizontal
 * key-level / ray annotations inside the price pane.
 */
export function layoutAnnotationLabels(
  input: AnnotationLabelLayoutInput,
): AnnotationLabelCluster[] {
  const labelHeight = Math.max(12, input.labelHeight ?? DEFAULT_LABEL_HEIGHT);
  const labelGap = Math.max(0, input.labelGap ?? DEFAULT_LABEL_GAP);
  const step = labelHeight + labelGap;
  const paneTop = input.pricePaneTop;
  const paneBottom = input.pricePaneTop + input.pricePaneHeight;
  if (input.pricePaneHeight <= 0 || input.width <= 0 || input.items.length === 0) {
    return [];
  }

  const visibleItems = input.items
    .filter(
      (item) =>
        Number.isFinite(item.screenY) &&
        item.screenY >= paneTop &&
        item.screenY <= paneBottom,
    )
    .sort(compareItems);

  if (visibleItems.length === 0) return [];

  // 1. Merge adjacent annotations whose vertical gap is smaller than labelHeight.
  const groups: AnnotationLabelItem[][] = [];
  for (const item of visibleItems) {
    const current = groups[groups.length - 1];
    if (current) {
      const prev = current[current.length - 1]!;
      if (item.screenY - prev.screenY < labelHeight) {
        current.push(item);
        continue;
      }
    }
    groups.push([item]);
  }

  const { maxWidthPx, maxTitleChars, rightInsetPx } = resolveWidthBudget(input);
  const labelRight = input.width - rightInsetPx;
  const labelLeft = Math.max(0, labelRight - maxWidthPx);
  // Volume ends at the last bar, leaving the space to its right usable.
  const clearsVolume =
    typeof input.lastBarX === "number" &&
    Number.isFinite(input.lastBarX) &&
    input.lastBarX + LAST_BAR_PAD <= labelLeft;
  const volumeHeight = clearsVolume ? 0 : Math.max(0, input.volumeHeight ?? 0);
  const minY = paneTop + PANE_EDGE_PAD;
  const safeBottom = paneBottom - volumeHeight - PANE_EDGE_PAD;
  const maxY = Math.max(minY, safeBottom - labelHeight);

  const chipBand =
    typeof input.lastPriceChipTop === "number" &&
    Number.isFinite(input.lastPriceChipTop) &&
    typeof input.lastPriceChipBottom === "number" &&
    Number.isFinite(input.lastPriceChipBottom)
      ? {
          top: input.lastPriceChipTop - PRICE_CHIP_PAD,
          bottom: input.lastPriceChipBottom + PRICE_CHIP_PAD,
        }
      : null;

  const legendRect = input.legendAvoidRect ?? null;
  const legendHorizontalOverlap =
    legendRect !== null &&
    labelLeft < legendRect.right &&
    labelRight > legendRect.left;

  const clampY = (y: number): number => Math.min(maxY, Math.max(minY, y));

  // 2. Initial obstacle-aware placement per cluster.
  const placed: Array<AnnotationLabelCluster & { mutableY: number; mutableShifted: boolean }> =
    groups.map((members) => {
      const primary = pickPrimary(members);
      const anchorY = primary.screenY;
      const idealTop = anchorY - labelHeight / 2;
      let clampedFromVolume = false;
      let shiftedForObstacle = false;

      let y = idealTop;
      if (y > maxY) {
        y = maxY;
        if (volumeHeight > 0 && anchorY > safeBottom) {
          clampedFromVolume = true;
        }
      } else if (y < minY) {
        y = minY;
      }

      if (
        legendHorizontalOverlap &&
        legendRect !== null &&
        overlapsRange(y, labelHeight, legendRect.top, legendRect.bottom)
      ) {
        const belowLegend = clampY(legendRect.bottom + LEGEND_PAD);
        if (belowLegend !== y) {
          y = belowLegend;
          shiftedForObstacle = true;
        }
      }

      if (chipBand && overlapsRange(y, labelHeight, chipBand.top, chipBand.bottom)) {
        const above = chipBand.top - labelHeight;
        const below = chipBand.bottom;
        const canAbove = above >= minY;
        const canBelow = below <= maxY;
        if (canAbove && (!canBelow || Math.abs(idealTop - above) <= Math.abs(below - idealTop))) {
          y = above;
          shiftedForObstacle = true;
        } else if (canBelow) {
          y = below;
          shiftedForObstacle = true;
        }
      }

      const displayTitle = truncateAnnotationTitle(primary.title, maxTitleChars);
      return {
        clusterId: primary.overlayId,
        anchorY,
        y,
        mutableY: y,
        mutableShifted: shiftedForObstacle,
        rightInsetPx,
        maxWidthPx,
        primary,
        displayTitle,
        overflowCount: members.length - 1,
        items: members,
        selected: members.some((item) => Boolean(item.selected)),
        clampedFromVolume,
        shiftedForObstacle,
      };
    });

  // 3. De-overlap consecutive clusters vertically (forward pass, then backward clamp pass).
  placed.sort((a, b) => a.mutableY - b.mutableY || Number(b.selected) - Number(a.selected));
  for (let i = 1; i < placed.length; i += 1) {
    const prev = placed[i - 1]!;
    const curr = placed[i]!;
    if (curr.mutableY < prev.mutableY + step) {
      if (curr.selected && !prev.selected) {
        prev.mutableY = clampY(curr.mutableY - step);
        prev.mutableShifted = true;
      } else {
        curr.mutableY = clampY(prev.mutableY + step);
        curr.mutableShifted = true;
      }
      if (
        chipBand &&
        overlapsRange(curr.mutableY, labelHeight, chipBand.top, chipBand.bottom)
      ) {
        const below = chipBand.bottom;
        if (below <= maxY) {
          curr.mutableY = below;
        }
      }
    }
  }
  for (let i = placed.length - 2; i >= 0; i -= 1) {
    const curr = placed[i]!;
    const next = placed[i + 1]!;
    if (curr.mutableY + step > next.mutableY) {
      curr.mutableY = clampY(next.mutableY - step);
      curr.mutableShifted = true;
    }
  }

  return placed.map(({ mutableY, mutableShifted, ...rest }) => ({
    ...rest,
    y: Math.round(mutableY),
    shiftedForObstacle: mutableShifted,
  }));
}

import { describe, expect, it, vi } from "vitest";
import type { SystemTradingModeInterval } from "@talaria/types";
import {
  SYSTEM_MODE_BAND_ACCENTS,
  SYSTEM_MODE_BAND_COLORS,
  formatModeDuration,
  projectSystemModeBackgrounds,
  projectSystemModeBands,
} from "../src/chart/system-mode-bands.js";
import { HttpGatewayClient } from "../src/renderer/lib/gateway-client.js";

const BASE = 1_700_000_000_000;

const SAMPLE_INTERVALS: readonly SystemTradingModeInterval[] = [
  {
    mode: "ACTIVE",
    startTs: BASE,
    endTs: BASE + 3_600_000,
    reason: "Normal operation",
    actorId: "human:ops",
  },
  {
    mode: "LATCHED_STOP",
    startTs: BASE + 3_600_000,
    endTs: BASE + 3_600_000 + 5_400_000, // 1h 30m
    reason: "Reconciliation mismatch",
    actorId: "reconciler",
  },
  {
    mode: "ANALYSIS_ONLY",
    startTs: BASE + 9_000_000,
    endTs: BASE + 9_000_000 + 90_000_000, // 1d 1h
    reason: "Human released latching stop",
    actorId: "human:ops",
  },
  {
    mode: "REDUCING",
    startTs: BASE + 99_000_000,
    endTs: BASE + 99_000_000 + 45_000, // 45s
    reason: "Consecutive losses",
    actorId: "circuit-breaker",
  },
];

describe("system-mode-bands Vela Background projection", () => {
  it("formats compact durations in zh-CN and en", () => {
    expect(formatModeDuration(0, "zh-CN")).toBe("0秒");
    expect(formatModeDuration(45_000, "zh-CN")).toBe("45秒");
    expect(formatModeDuration(900_000, "zh-CN")).toBe("15分");
    expect(formatModeDuration(5_400_000, "zh-CN")).toBe("1小时30分");
    expect(formatModeDuration(90_000_000, "zh-CN")).toBe("1天1小时");
    expect(formatModeDuration(86_400_000, "en")).toBe("1d");
    expect(formatModeDuration(7_200_000, "en")).toBe("2h");
    expect(formatModeDuration(5_400_000, "en")).toBe("1h 30m");
    expect(formatModeDuration(45_000, "en")).toBe("45s");
  });

  it("projects non-ACTIVE intervals into Vela Background spans with soft red/amber/orange colors and localized metadata", () => {
    const zhBands = projectSystemModeBands(SAMPLE_INTERVALS, { locale: "zh-CN" });
    expect(zhBands).toHaveLength(3);

    expect(zhBands[0]).toMatchObject({
      mode: "LATCHED_STOP",
      startTs: BASE + 3_600_000,
      endTs: BASE + 9_000_000,
      durationMs: 5_400_000,
      durationLabel: "1小时30分",
      modeLabel: "单向停止已锁死",
      label: "单向停止已锁死 · 1小时30分",
      reason: "Reconciliation mismatch",
      actorId: "reconciler",
      color: SYSTEM_MODE_BAND_COLORS.LATCHED_STOP,
      accentColor: SYSTEM_MODE_BAND_ACCENTS.LATCHED_STOP,
      background: {
        paneId: "price",
        from: BASE + 3_600_000,
        to: BASE + 9_000_000,
        color: SYSTEM_MODE_BAND_COLORS.LATCHED_STOP,
      },
    });
    expect(zhBands[1]).toMatchObject({
      mode: "ANALYSIS_ONLY",
      durationLabel: "1天1小时",
      modeLabel: "仅分析模式",
      color: SYSTEM_MODE_BAND_COLORS.ANALYSIS_ONLY,
    });
    expect(zhBands[2]).toMatchObject({
      mode: "REDUCING",
      durationLabel: "45秒",
      modeLabel: "只减仓模式",
      color: SYSTEM_MODE_BAND_COLORS.REDUCING,
    });

    const enBands = projectSystemModeBands(SAMPLE_INTERVALS, {
      locale: "en",
      paneId: "custom-pane",
      overlay: true,
      labelResolver: (mode) => `MODE:${mode}`,
    });
    expect(enBands[0]?.label).toBe("MODE:LATCHED_STOP · 1h 30m");
    expect(enBands[0]?.background.paneId).toBe("custom-pane");
    expect(enBands[0]?.background.overlay).toBe(true);

    const backgrounds = projectSystemModeBackgrounds(SAMPLE_INTERVALS, { locale: "zh-CN" });
    expect(backgrounds).toHaveLength(3);
    expect(backgrounds.map((b) => b.color)).toEqual([
      SYSTEM_MODE_BAND_COLORS.LATCHED_STOP,
      SYSTEM_MODE_BAND_COLORS.ANALYSIS_ONLY,
      SYSTEM_MODE_BAND_COLORS.REDUCING,
    ]);
  });

  it("hides all bands when master visibility toggle is false and clamps to viewport range", () => {
    expect(projectSystemModeBands(SAMPLE_INTERVALS, { visible: false })).toEqual([]);
    expect(projectSystemModeBackgrounds(SAMPLE_INTERVALS, { visible: false })).toEqual([]);

    const clamped = projectSystemModeBands(SAMPLE_INTERVALS, {
      locale: "en",
      clampRange: {
        fromTs: BASE + 4_000_000,
        toTs: BASE + 9_600_000,
      },
    });
    expect(clamped).toHaveLength(2);
    expect(clamped[0]?.startTs).toBe(BASE + 4_000_000);
    expect(clamped[0]?.endTs).toBe(BASE + 9_000_000);
    expect(clamped[1]?.startTs).toBe(BASE + 9_000_000);
    expect(clamped[1]?.endTs).toBe(BASE + 9_600_000);
    expect(clamped[1]?.durationLabel).toBe("10m");
  });

  it("calls GET /api/system/mode-history with fromTs and toTs query parameters", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new HttpGatewayClient({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "test-token",
      });

      await client.getSystemModeIntervals({ fromTs: 1_000, toTs: 5_000 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        "http://127.0.0.1:47821/api/system/mode-history?fromTs=1000&toTs=5000",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

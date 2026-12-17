import { z } from "zod";

export const OUTPUT_SOURCES = ["HUMAN", "SCRIPT", "AI"] as const;
export const OutputSourceSchema = z.enum(OUTPUT_SOURCES);
export type OutputSource = z.infer<typeof OutputSourceSchema>;

export const ANALYSIS_MODES = ["LIVE", "BACKTEST"] as const;
export const AnalysisModeSchema = z.enum(ANALYSIS_MODES);
export type AnalysisMode = z.infer<typeof AnalysisModeSchema>;

export const LEGACY_OUTPUT_SOURCE_MAP: Readonly<Record<string, OutputSource>> = {
  HUMAN: "HUMAN",
  SCRIPT: "SCRIPT",
  DETERMINISTIC: "SCRIPT",
  AI: "AI",
  AGENT: "AI",
  CO_PILOT: "AI",
};

/**
 * Deterministically maps persisted 4-source values (`DETERMINISTIC -> SCRIPT`,
 * `AGENT | CO_PILOT -> AI`) to the 3-source contract on read/migration.
 */
export function migrateLegacyOutputSource(raw: unknown): OutputSource {
  if (typeof raw === "string") {
    const mapped = LEGACY_OUTPUT_SOURCE_MAP[raw];
    if (mapped) {
      return mapped;
    }
  }
  return OutputSourceSchema.parse(raw);
}

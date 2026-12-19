export type SkillViolationRule =
  | "FORBIDDEN_SHARED_DIR"
  | "MISSING_SKILL_MD"
  | "INVALID_FRONTMATTER"
  | "DUPLICATE_SKILL_NAME"
  | "FORBIDDEN_CROSS_SKILL_REF"
  | "BROKEN_RELATIVE_LINK"
  | "RETIRED_IDENTIFIER"
  | "UNKNOWN_PLUGIN_ID"
  | "UNKNOWN_MCP_TOOL";

export interface SkillViolation {
  readonly rule: SkillViolationRule;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface CheckSkillsOptions {
  readonly workspaceRoot?: string;
  readonly gitRef?: string;
}

export interface CheckSkillsReport {
  readonly checkedSkills: number;
  readonly checkedFiles: number;
  readonly validPluginCount: number;
  readonly validMcpToolCount: number;
  readonly excludedClassicCount: number;
  readonly violations: readonly SkillViolation[];
}

export interface CheckSkillsReminderOptions {
  readonly workspaceRoot?: string;
  readonly range?: string;
  readonly commit?: string;
}

export interface SkillReminderReport {
  readonly shouldRemind: boolean;
  readonly touchedContractPaths: readonly string[];
  readonly touchedSkills: boolean;
  readonly message: string;
}

export const RETIRED_IDS: Readonly<Record<string, string>>;
export const CONTRACT_REMINDER_PATHS: readonly string[];

export function checkSkills(options?: CheckSkillsOptions): CheckSkillsReport;
export function checkSkillsReminder(options?: CheckSkillsReminderOptions): SkillReminderReport;

export type BoundaryViolationRule =
  | "DAG_VIOLATION"
  | "BANNED_PACKAGE"
  | "ZERO_IO_VIOLATION"
  | "WALL_CLOCK_VIOLATION"
  | "NON_DETERMINISM_VIOLATION"
  | "PRECISION_VIOLATION"
  | "UNCLASSIFIED_PACKAGE";

export interface BoundaryViolation {
  readonly rule: BoundaryViolationRule;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface BoundaryCheckReport {
  readonly checkedPackages: number;
  readonly checkedFiles: number;
  readonly violations: readonly BoundaryViolation[];
}

export function checkBoundaries(workspaceRoot: string): BoundaryCheckReport;

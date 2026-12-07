export const TALARIA_LAUNCHER_BUNDLE_ID: string;

export interface ValidateLauncherTargetOptions {
  readonly readBundleId?: (plistPath: string) => string | null;
}

export interface ParsedInstallLauncherArgs {
  readonly target: string;
  readonly mode: "live" | "demo";
  readonly keepDaemon: boolean;
  readonly launch: boolean;
}

export function parseArgs(argv: readonly string[]): ParsedInstallLauncherArgs;

export function readBundleIdentifier(plistPath: string): string | null;

export function validateLauncherTarget(
  targetPath: string,
  options?: ValidateLauncherTargetOptions,
): string;

export function swapAppBundleWithBackup(
  tmpAppPath: string,
  targetPath: string,
  options?: ValidateLauncherTargetOptions,
): void;

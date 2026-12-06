export const TALARIA_LAUNCHER_BUNDLE_ID: string;

export interface ValidateLauncherTargetOptions {
  readonly readBundleId?: (plistPath: string) => string | null;
}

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

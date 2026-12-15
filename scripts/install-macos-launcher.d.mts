export const TALARIA_LAUNCHER_BUNDLE_ID: string;
export const TALARIA_LAUNCHER_ICON_FILE: string;

export interface InstallAppIconOptions {
  readonly setPlistIcon?: (plistPath: string, iconFile: string) => void;
}

export interface ValidateLauncherTargetOptions {
  readonly readBundleId?: (plistPath: string) => string | null;
}

export interface ParsedInstallLauncherArgs {
  readonly target: string;
  readonly mode: "live" | "demo";
  readonly keepDaemon: boolean;
  readonly launch: boolean;
  readonly sign?: string;
}

export interface CodesignIdentity {
  readonly hash: string;
  readonly name: string;
}

export interface PreferredCodesignIdentity extends CodesignIdentity {
  readonly kind: "Developer ID Application" | "Apple Development" | "Mac Developer";
}

export interface ResolvedCodesignIdentity {
  readonly identity: string;
  readonly label: string;
  readonly mode: "auto" | "explicit";
  readonly isAdhoc: boolean;
}

export function parseCodesignIdentities(output: string): CodesignIdentity[];

export function selectPreferredCodesignIdentity(
  identities: readonly CodesignIdentity[],
): PreferredCodesignIdentity | null;

export function listLocalCodesignIdentities(): CodesignIdentity[];

export function resolveCodesignIdentity(options?: {
  readonly requested?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly listIdentities?: () => readonly CodesignIdentity[];
}): ResolvedCodesignIdentity;

export function signAppBundle(
  appPath: string,
  resolvedSigning: ResolvedCodesignIdentity,
  options?: {
    readonly runCmd?: (cmd: string, args: readonly string[]) => void;
    readonly stderr?: NodeJS.WriteStream;
  },
): ResolvedCodesignIdentity;

export function parseArgs(argv: readonly string[]): ParsedInstallLauncherArgs;

export function readBundleIdentifier(plistPath: string): string | null;

export function installAppIcon(
  appBundlePath: string,
  iconSourcePath: string,
  options?: InstallAppIconOptions,
): void;

export function validateLauncherTarget(
  targetPath: string,
  options?: ValidateLauncherTargetOptions,
): string;

export function swapAppBundleWithBackup(
  tmpAppPath: string,
  targetPath: string,
  options?: ValidateLauncherTargetOptions,
): void;

export interface BuildLauncherSourceOptions {
  readonly repoRoot: string;
  readonly desktopDir: string;
  readonly mainEntry: string;
  readonly rendererHtml: string;
  readonly defaultArgs: readonly string[];
}

export function buildLauncherSource(options: BuildLauncherSourceOptions): string;

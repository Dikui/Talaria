export interface TalariaLogoMarkProps {
  readonly className?: string;
}

/** Crisp 3-candle ascending brand mark matching the Talaria desktop icon. */
export function TalariaLogoMark({ className }: TalariaLogoMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="12 10 76 80"
      fill="currentColor"
      aria-hidden="true"
      data-testid="talaria-logo-mark"
      className={className}
    >
      <rect x="25.2" y="35" width="3.6" height="50" rx="1.8" />
      <rect x="18.8" y="43" width="16.4" height="34" rx="4" />
      <rect x="48.2" y="25" width="3.6" height="50" rx="1.8" />
      <rect x="41.8" y="33" width="16.4" height="34" rx="4" />
      <rect x="71.2" y="15" width="3.6" height="50" rx="1.8" />
      <rect x="64.8" y="23" width="16.4" height="34" rx="4" />
    </svg>
  );
}

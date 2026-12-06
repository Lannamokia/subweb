export function BrandMark({ size = 40 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      role="img"
      aria-label="subweb"
      className="brand-mark"
    >
      <defs>
        <linearGradient id="brand-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#5b9dff" />
          <stop offset="100%" stopColor="#7c5cff" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="44" height="44" rx="12" fill="url(#brand-gradient)" />
      <rect x="9" y="12" width="30" height="5" rx="2.5" fill="#fff" opacity="0.95" />
      <rect x="9" y="21.5" width="22" height="5" rx="2.5" fill="#fff" opacity="0.75" />
      <rect x="9" y="31" width="26" height="5" rx="2.5" fill="#fff" opacity="0.55" />
    </svg>
  );
}

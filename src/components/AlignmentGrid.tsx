export const ALIGNMENT_ROWS = [
  [7, 8, 9],
  [4, 5, 6],
  [1, 2, 3],
] as const;

export function AlignmentGrid({
  value,
  onChange,
  disabled,
  testIdPrefix = 'alignment',
}: {
  value: number | null;
  onChange: (alignment: number) => void;
  disabled?: boolean;
  testIdPrefix?: string;
}) {
  return (
    <div className="style-align-grid">
      {ALIGNMENT_ROWS.flat().map((alignment) => (
        <button
          key={alignment}
          type="button"
          className={`align-cell${value === alignment ? ' active' : ''}`}
          disabled={disabled}
          data-testid={`${testIdPrefix}-${alignment}`}
          aria-label={`对齐 ${alignment}`}
          aria-pressed={value === alignment}
          onClick={() => onChange(alignment)}
        >
          {alignment}
        </button>
      ))}
    </div>
  );
}

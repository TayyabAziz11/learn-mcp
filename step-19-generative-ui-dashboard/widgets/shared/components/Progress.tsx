// A progress bar. With a known fraction it fills to that point; without
// one (a Workflow step that reports no percentage) it shows a moving bar.
export function Progress({ fraction }: { fraction?: number }) {
  const known = fraction !== undefined && Number.isFinite(fraction);
  return (
    <div className="progress-track" role="progressbar" aria-valuenow={known ? Math.round(fraction * 100) : undefined}>
      <div
        className={known ? "progress-fill" : "progress-fill indeterminate"}
        style={known ? { width: `${Math.min(Math.max(fraction, 0), 1) * 100}%` } : undefined}
      />
    </div>
  );
}

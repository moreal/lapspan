const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const timestamps = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export function duration(ms: number) {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${seconds.format(ms / 1_000)} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1_000) % 60}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor(ms / 60_000) % 60}m`;
}

export function Timestamp(props: { instant: number }) {
  return <time datetime={new Date(props.instant).toISOString()}>{timestamps.format(props.instant)}</time>;
}

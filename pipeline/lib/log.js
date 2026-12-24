/** Tiny logger: timestamps + elapsed seconds, silent when quiet. */
export function createLogger({ quiet = false, prefix = 'databox' } = {}) {
  const t0 = Date.now();
  const stamp = () => {
    const dt = (Date.now() - t0) / 1000;
    return `[${prefix} +${dt.toFixed(1)}s]`;
  };
  return {
    info(...args) {
      if (!quiet) console.log(stamp(), ...args);
    },
    step(...args) {
      console.log(stamp(), ...args);
    },
    warn(...args) {
      console.warn(stamp(), 'WARN', ...args);
    },
    error(...args) {
      console.error(stamp(), 'ERROR', ...args);
    },
    elapsed() {
      return (Date.now() - t0) / 1000;
    },
  };
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatInt(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

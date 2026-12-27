// Environment variable helpers: VIDEOWISE_* is the preferred prefix; legacy FKM_* names stay accepted.
export const envNames = (name) => [`VIDEOWISE_${name}`, `FKM_${name}`];
export function envValue(name, fallback) {
  for (const n of envNames(name)) {
    const v = process.env[n];
    if (v !== undefined && v !== '') return v;
  }
  return fallback;
}

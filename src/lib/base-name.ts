import { toUSVString } from 'util';

/**
 * Reduce a caller- or server-supplied file name to its base name.
 *
 * Takes everything after the last `/` or `\` (on every OS), so directory parts, `..` segments and absolute paths
 * cannot place a file outside a folder it is joined to. An empty result, `.` or `..` becomes `fallback`. An unpaired
 * surrogate is replaced by U+FFFD. Ordinary names, including spaces, Unicode and dots, are unchanged.
 * @internal
 */
export function toBaseName(name: string, fallback = 'file'): string {
  // An unpaired surrogate becomes U+FFFD: the disk would store it that way, and encodeURIComponent throws on it
  const base = toUSVString(name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1));
  return base === '' || base === '.' || base === '..' ? fallback : base;
}

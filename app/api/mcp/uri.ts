export const SCHEME = 'automator://';

export const uriOf = (...segments: (string | number)[]): string =>
  SCHEME + segments.map((segment) => encodeURIComponent(segment)).join('/');

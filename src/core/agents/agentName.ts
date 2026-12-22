// An Agent name is also a safe file stem (no `/`, spaces, leading dot or `..` segments).
const VALID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MAX_AGENT_NAME_LENGTH = 100;

// The one validator for DB and file Agents, so a valid name can always be exported, renamed and written as a file.
export function isValidAgentName(name: string): boolean {
  return name.length <= MAX_AGENT_NAME_LENGTH && VALID.test(name);
}

function camelCase(part: string): string {
  return part
    .split(/\s+/)
    .map((word) => word.replace(/[^A-Za-z0-9._-]/g, ''))
    .filter((word) => word !== '')
    .map((word, index) =>
      index === 0 ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join('');
}

// `Default / MR Watch` -> `default-mrWatch`: split on `/`, camelCase each part, join with `-`.
// A name that is already valid is returned untouched (case included).
export function normalizeAgentName(raw: string): string {
  if (isValidAgentName(raw)) return raw;
  const joined = raw
    .split('/')
    .map(camelCase)
    .filter((part) => part !== '')
    .join('-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, MAX_AGENT_NAME_LENGTH);
  return joined === '' ? 'agent' : joined;
}

// Picks `base`, or `base-2`, `base-3`, ... when its lowercase form is in `taken`. Does not modify `taken`.
export function uniqueAgentName(base: string, taken: ReadonlySet<string>): string {
  let candidate = base;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) {
    const suffix = `-${n}`;
    candidate = `${base.slice(0, MAX_AGENT_NAME_LENGTH - suffix.length)}${suffix}`;
  }
  return candidate;
}

// Normalizes a list; case-insensitive collisions get -2, -3, ... in input order.
export function normalizeAgentNames(raw: string[]): string[] {
  const taken = new Set<string>();
  return raw.map((name) => {
    const unique = uniqueAgentName(normalizeAgentName(name), taken);
    taken.add(unique.toLowerCase());
    return unique;
  });
}

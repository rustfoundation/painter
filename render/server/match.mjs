// Name matching shared by every search box and table filter.
//
// Plain text is an exact, case-insensitive name. Only `*` (any run of characters) and `?` (one
// character) make a query fuzzy: `tokio*`, `*-sys`, `*serde*`, `serde_?son`. Suggestion dropdowns are
// the exception: they always offer partial matches so the user can pick an exact name.

export const hasWildcard = (q) => /[*?]/.test(String(q ?? ''));

const escapeRe = (c) => (/[\\^$.|+()[\]{}]/.test(c) ? `\\${c}` : c);
const toRegexBody = (q) => [...q].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : escapeRe(c))).join('');

/** Cypher `=~` pattern (full-string, case-insensitive) for a wildcard query. */
export const wildcardRegex = (q) => `(?i)${toRegexBody(String(q).trim())}`;

/** JS predicate on a name: exact (case-insensitive) without wildcards, the pattern with them. */
export const nameTester = (q) => {
  const text = String(q ?? '').trim();
  if (!text) return () => true;
  if (!hasWildcard(text)) {
    const lower = text.toLowerCase();
    return (name) => String(name).toLowerCase() === lower;
  }
  const re = new RegExp(`^${toRegexBody(text)}$`, 'i');
  return (name) => re.test(String(name));
};

/**
 * Longest literal run of a wildcard query (`*tokio-*util` -> `tokio-`), so a pattern search can seed
 * from an index-backed CONTAINS before the regex filters it. Empty when the query is all wildcards.
 */
export const longestLiteral = (q) =>
  String(q)
    .split(/[*?]+/)
    .reduce((best, part) => (part.length > best.length ? part : best), '');

/**
 * Cypher filter on `expr` driven by the `$q` / `$re` parameters from `nameParams`: empty matches
 * everything, `$re` null is an exact case-insensitive comparison, otherwise the wildcard regex.
 */
export const nameFilter = (expr) => `($q = '' OR ($re IS NULL AND toLower(${expr}) = $q) OR ($re IS NOT NULL AND ${expr} =~ $re))`;

export const nameParams = (q) => {
  const text = String(q ?? '').trim();
  return { q: text.toLowerCase(), re: hasWildcard(text) ? wildcardRegex(text) : null };
};

/**
 * Binds `v` to crate `a`'s current version: crates.io's default version (`Crate.default_version`), or the
 * highest version (`Version.latest`) when that is unset, not imported yet, or older than a stable release.
 * The registry job sets the default from a daily dump while versions arrive hourly, so a highest version
 * with no `meta_registry` was published after the default was chosen. One the dump did know is left to
 * crates.io's choice, which skips yanked versions and pre-releases.
 */
export const CURRENT_VERSION = `
  CALL {
    WITH a
    OPTIONAL MATCH (d:Version {name: a.name, version: a.default_version})
    OPTIONAL MATCH (a)-[:VERSION_OF]->(n:Version {latest: true})
    WITH CASE WHEN d IS NULL OR (n.semver_pre = '' AND n.meta_registry IS NULL) THEN n ELSE d END AS v
    WHERE v IS NOT NULL
    RETURN v LIMIT 1
  }`;

/** Above this many crates a pattern filters the pool instead of anchoring on the names. */
const NAME_ANCHOR_MAX = 2000;

/** Crates a version table ranks by default. `all` versions of a crate are ~40x the reads of its current one. */
export const DEFAULT_POOL = { latest: 2000, all: 500 };
const MAX_POOL = 50_000;

/** `pool` query parameter: how many of the most-downloaded crates to rank; null = every crate (`all`). */
export const parsePool = (value, scope) => {
  if (value === 'all') return null;
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_POOL, Math.max(100, n)) : DEFAULT_POOL[scope];
};

/** Crate names for a table filter: exact (any case) or a pattern, at most `max + 1`. */
const namesFor = async (read, int, text, names, max) => {
  if (hasWildcard(text)) {
    if (names?.ready) return names.match(text, max + 1);
    const rows = await read(`MATCH (c:Crate) WHERE c.name =~ $re RETURN c.name AS name LIMIT $max`, { re: wildcardRegex(text), max: int(max + 1) });
    return rows.map((r) => r.name);
  }
  const typed = [...new Set([text, text.toLowerCase(), names?.fold(text)].filter(Boolean))];
  const exact = (await read(`MATCH (c:Crate) WHERE c.name IN $names RETURN c.name AS name`, { names: typed })).map((r) => r.name);
  if (exact.length || names?.ready) return exact;
  return (await read(`MATCH (c:Crate) WHERE toLower(c.name) = $q RETURN c.name AS name LIMIT 1`, { q: text.toLowerCase() })).map((r) => r.name);
};

/** The filter's crate names when they are few enough to start a query from, else null (no filter, or a broad pattern). */
export const anchorNames = async (read, int, q, names) => {
  const text = String(q ?? '').trim();
  if (!text) return null;
  const found = await namesFor(read, int, text, names, NAME_ANCHOR_MAX);
  return found.length > NAME_ANCHOR_MAX ? null : found;
};

/**
 * Where a version table (unsafe, build, native, diffs) reads its rows from. Ranking every version in
 * scope reads each one from disk, which no longer fits the page cache, so the rows come from a bounded
 * set of crates: the ones the name filter matches, else the `pool` most-downloaded. `pool` null scans
 * every version. `from` ends in WHERE; splice predicates on `v` after it.
 */
export const versionSource = async (read, int, { q, scope, pool, names }) => {
  const text = String(q ?? '').trim();
  const versions = scope === 'all' ? 'MATCH (a)-[:VERSION_OF]->(v:Version)' : CURRENT_VERSION;
  const anchor = await anchorNames(read, int, text, names);
  if (anchor) return { from: `MATCH (a:Crate) WHERE a.name IN $crateNames ${versions} WITH v WHERE`, params: { crateNames: anchor }, pool: null };
  const re = text ? { nameRe: wildcardRegex(text) } : {};
  if (pool === null) {
    return { from: `MATCH (v:Version) WHERE ${scope === 'all' ? 'true' : 'v.latest = true'}${text ? ' AND v.name =~ $nameRe' : ''} AND`, params: re, pool: null };
  }
  return {
    from: `MATCH (a:Crate) WHERE a.downloads IS NOT NULL WITH a ORDER BY a.downloads DESC LIMIT $pool
     ${text ? 'WITH a WHERE a.name =~ $nameRe' : ''} ${versions} WITH v WHERE`,
    params: { ...re, pool: int(pool) },
    pool,
  };
};

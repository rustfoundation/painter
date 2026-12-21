import neo4j from 'neo4j-driver';
import { CURRENT_VERSION, versionSource } from './match.mjs';

// `scope` 'latest' is served by idx_is_latest; 'all' is a label scan (seconds on millions of versions).

export const SORTS = {
  total: 'v.unsafe_total',
  functions: 'v.unsafe_functions',
  exprs: 'v.unsafe_exprs',
  impls: 'v.unsafe_impls',
  traits: 'v.unsafe_traits',
  methods: 'v.unsafe_methods',
  density: 'density',
  share: 'share',
  lines: 'v.rs_lines',
  files: 'v.rs_files',
  forbidFiles: 'v.rs_forbid_files',
  failed: 'v.rs_files_failed',
  name: 'v.name',
};

const RETURN_ROW = `
  RETURN v.name AS name, v.version AS version, coalesce(v.latest, false) AS latest,
         v.unsafe_total AS total,
         v.unsafe_functions AS functions, v.unsafe_exprs AS exprs, v.unsafe_impls AS impls,
         v.unsafe_traits AS traits, v.unsafe_methods AS methods,
         v.safe_functions AS safeFunctions, v.safe_exprs AS safeExprs, v.safe_impls AS safeImpls,
         v.safe_traits AS safeTraits, v.safe_methods AS safeMethods,
         v.rs_files AS files, v.rs_files_failed AS filesFailed, v.rs_lines AS lines, v.rs_bytes AS bytes,
         v.rs_forbid_files AS forbidFiles, v.forbids_unsafe AS forbidsUnsafe,
         coalesce(v.has_build_script, false) AS hasBuildScript,
         v.unsafe_scanner AS scanner, toString(v.unsafe_scanned_at) AS scannedAt, v.unsafe_error AS error,
         density, share`;

const DERIVED = `
  WITH v,
       CASE WHEN v.rs_lines > 0 THEN 1000.0 * v.unsafe_exprs / v.rs_lines ELSE 0.0 END AS density,
       CASE WHEN v.unsafe_exprs + v.safe_exprs > 0
            THEN 1.0 * v.unsafe_exprs / (v.unsafe_exprs + v.safe_exprs) ELSE 0.0 END AS share`;

const scopeClause = (scope) => (scope === 'all' ? 'true' : 'v.latest = true');

// Aggregates every version in scope, so callers should cache it.
export const unsafeStats = async (read, scope) => {
  const rows = await read(
    `MATCH (v:Version) WHERE ${scopeClause(scope)}
     RETURN count(v) AS versions,
            count(v.unsafe_scanner) AS scanned,
            count(v.unsafe_error) AS unreadable,
            count(CASE WHEN v.unsafe_total > 0 THEN 1 END) AS withUnsafe,
            count(CASE WHEN v.forbids_unsafe THEN 1 END) AS forbids,
            count(CASE WHEN v.has_build_script THEN 1 END) AS buildScripts,
            sum(v.unsafe_functions) AS functions, sum(v.unsafe_exprs) AS exprs, sum(v.unsafe_impls) AS impls,
            sum(v.unsafe_traits) AS traits, sum(v.unsafe_methods) AS methods,
            sum(v.safe_functions) AS safeFunctions, sum(v.safe_exprs) AS safeExprs, sum(v.safe_impls) AS safeImpls,
            sum(v.safe_traits) AS safeTraits, sum(v.safe_methods) AS safeMethods,
            sum(v.rs_lines) AS lines, sum(v.rs_files) AS files, sum(v.rs_files_failed) AS filesFailed,
            [count(CASE WHEN v.unsafe_total = 0 THEN 1 END),
             count(CASE WHEN v.unsafe_total >= 1 AND v.unsafe_total <= 10 THEN 1 END),
             count(CASE WHEN v.unsafe_total > 10 AND v.unsafe_total <= 100 THEN 1 END),
             count(CASE WHEN v.unsafe_total > 100 AND v.unsafe_total <= 1000 THEN 1 END),
             count(CASE WHEN v.unsafe_total > 1000 THEN 1 END)] AS histogram`,
  );
  return { scope, ...rows[0] };
};

// Returns one row more than `limit` when more exist (`hasMore`).
export const unsafeTop = async (read, { scope, pool, names, sort, desc, q, forbids, build, minLines, minUnsafe, limit, offset }) => {
  const src = await versionSource(read, neo4j.int, { q, scope, pool, names });
  const order = SORTS[sort] ?? SORTS.total;
  const rows = await read(
    `${src.from} v.unsafe_scanner IS NOT NULL AND v.unsafe_error IS NULL
       AND ($forbids = 'any' OR ($forbids = 'yes' AND v.forbids_unsafe = true)
            OR ($forbids = 'no' AND coalesce(v.forbids_unsafe, false) = false))
       AND ($build = 'any' OR v.has_build_script = ($build = 'yes'))
       AND v.rs_lines >= $minLines
       AND v.unsafe_total >= $minUnsafe
     ${DERIVED}
     ORDER BY ${order} ${desc ? 'DESC' : 'ASC'}, v.name, v.version
     SKIP $offset LIMIT $limit
     ${RETURN_ROW}`,
    { ...src.params, forbids, build, minLines: neo4j.int(minLines), minUnsafe: neo4j.int(minUnsafe), offset: neo4j.int(offset), limit: neo4j.int(limit + 1) },
  );
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore, pool: src.pool };
};

/** Versions in a crate's history strip, newest kept. */
export const HISTORY_LIMIT = 300;

export const unsafeCrate = async (read, name) =>
  read(
    `MATCH (:Crate {name: $name})-[:VERSION_OF]->(v:Version)
     WITH v ORDER BY v.semver_major DESC, v.semver_minor DESC, v.semver_patch DESC, coalesce(v.semver_pre, '') = '' DESC, v.version DESC
     LIMIT $history
     ${DERIVED}
     ORDER BY v.semver_major, v.semver_minor, v.semver_patch, coalesce(v.semver_pre, '') = '', v.version
     ${RETURN_ROW}`,
    { name, history: neo4j.int(HISTORY_LIMIT) },
  );

/** Crates a dependency roll-up visits before it stops and reports itself truncated. */
const DEPS_CRATES_MAX = 500;

const SUM_FIELDS = ['total', 'functions', 'exprs', 'impls', 'traits', 'methods', 'lines'];

// Dev-dependencies are skipped at every hop; optional ones are included. Walked a level at a time, visiting
// each crate once: a variable-length path enumerates every route to it, which explodes with depth.
export const unsafeDeps = async (read, { crate, version, depth, limit }) => {
  const hops = Math.min(5, Math.max(1, depth));
  const [head] = await read(
    `MATCH (:Crate {name: $crate})-[:VERSION_OF]->(v:Version)
     WHERE ($version IS NULL AND v.latest = true) OR v.version = $version
     RETURN v.version AS version LIMIT 1`,
    { crate, version },
  );
  if (!head) return null;
  const seen = new Set();
  let truncated = false;
  let frontier = [];
  for (let hop = 0; hop < hops && (hop === 0 || frontier.length) && !truncated; hop += 1) {
    const rows = await read(
      `${hop === 0 ? 'MATCH (v:Version {name: $crate, version: $version})' : `MATCH (a:Crate) WHERE a.name IN $names ${CURRENT_VERSION}`}
       MATCH (v)-[d:DEPENDS_ON]->(dep:Crate) WHERE toLower(coalesce(d.kind, 'normal')) <> 'dev'
       WITH DISTINCT dep
       RETURN dep.name AS name ORDER BY coalesce(dep.downloads, 0) DESC`,
      hop === 0 ? { crate, version: head.version } : { names: frontier },
    );
    frontier = [];
    for (const { name } of rows) {
      if (seen.has(name)) continue;
      if (seen.size >= DEPS_CRATES_MAX) {
        truncated = true;
        break;
      }
      seen.add(name);
      frontier.push(name);
    }
  }
  const rows = seen.size
    ? await read(
        `MATCH (a:Crate) WHERE a.name IN $names
         ${CURRENT_VERSION}
         RETURN a.name AS name, v.version AS version, v.unsafe_total AS total, v.unsafe_functions AS functions, v.unsafe_exprs AS exprs,
                v.unsafe_impls AS impls, v.unsafe_traits AS traits, v.unsafe_methods AS methods, v.rs_lines AS lines,
                v.forbids_unsafe AS forbidsUnsafe, coalesce(v.has_build_script, false) AS hasBuildScript,
                v.unsafe_scanner IS NOT NULL AS scanned`,
        { names: [...seen] },
      )
    : [];
  const byName = new Map(rows.map((r) => [r.name, r]));
  const all = [...seen].map((name) => byName.get(name) ?? { name, version: null, total: null, exprs: null, lines: null, forbidsUnsafe: null, hasBuildScript: false, scanned: false });
  const summary = {
    crates: all.length,
    scanned: all.filter((r) => r.scanned).length,
    ...Object.fromEntries(SUM_FIELDS.map((f) => [f, all.reduce((n, r) => n + (r[f] ?? 0), 0)])),
    forbids: all.filter((r) => r.forbidsUnsafe).length,
    buildScripts: all.filter((r) => r.hasBuildScript).length,
  };
  all.sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.name.localeCompare(b.name));
  return {
    crate,
    version: head.version,
    depth: hops,
    truncated,
    summary,
    deps: all.slice(0, limit).map(({ name, version: v, total, exprs, lines, forbidsUnsafe, hasBuildScript, scanned }) => ({ name, version: v, total, exprs, lines, forbidsUnsafe, hasBuildScript, scanned })),
  };
};

import express from 'express';
import neo4j from 'neo4j-driver';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { config, describeConfig } from './config.mjs';
import { collectGraph } from './graph.mjs';
import { DEFAULT_FN_CAP, calleesOf, callerCrateNames, callersPage, parseCallersQuery, resolveSymbol, searchSymbols, symbolHome } from './callers.mjs';
import { crateOverview } from './overview.mjs';
import { hasWildcard, parsePool, wildcardRegex } from './match.mjs';
import { crateNames } from './names.mjs';
import { SORTS as UNSAFE_SORTS, unsafeCrate, unsafeDeps, unsafeStats, unsafeTop } from './unsafe.mjs';
import {
  BUILD_SORTS,
  DIFF_SORTS,
  NATIVE_SORTS,
  buildCrate,
  buildLinks,
  buildStats,
  buildTop,
  diffCrate,
  diffStats,
  diffTop,
  diffVersion,
  nativeCrate,
  nativeStats,
  nativeTop,
} from './metadata.mjs';
import {
  PROFILE_CRATES,
  PROFILE_CRATES_MAX,
  RELEASE_SORTS,
  RELEASE_SOURCES,
  busFactor,
  crateRegistry,
  dateRange,
  newUploaders,
  ownerAdditions,
  parseInstant,
  publisherLeaderboards,
  registryStats,
  releases,
  releasesHistogram,
  searchUsers,
  userProfile,
  versionPublisher,
} from './registry.mjs';
import { createLodJobs } from './lod/jobs.mjs';
import { LodIndex } from './lod/index.mjs';
import { createDriver, waitForNeo4j } from './db.mjs';
import { depsExpand, depsTree, parseDepsQuery } from './deps.mjs';
import { STATS_IDS, overviewStats, readStats, readStatsAges } from './stats.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, '..', 'dist');

const log = (...args) => console.log(new Date().toISOString(), ...args);

const driver = createDriver(config);

const clampLimit = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n) || n <= 0) return Math.min(fallback, config.neo4j.maxRows);
  return Math.min(n, config.neo4j.maxRows);
};

// The request a query runs for. When the client goes away (a newer keystroke, another view) its queries are
// terminated instead of holding the disk until the timeout. Results shared through a cache run outside a request.
const requests = new AsyncLocalStorage();
const shared = (fn) => requests.exit(fn);

const terminateQueries = async (id) => {
  const session = driver.session({ database: config.neo4j.database });
  try {
    await session.run(
      `SHOW TRANSACTIONS YIELD transactionId AS tx, metaData WHERE metaData.render = $id
       TERMINATE TRANSACTIONS tx YIELD message RETURN count(*)`,
      { id },
    );
  } catch (err) {
    log(`terminating an abandoned query failed: ${err.message}`);
  } finally {
    await session.close();
  }
};

const isTimeout = (err) => /Transaction(TimedOut|\.Terminated)|LockClientStopped/.test(err.code ?? '');

const readGraph = async (cypher, params = {}, { timeoutMs = config.neo4j.queryTimeoutMs } = {}) => {
  const request = requests.getStore();
  if (request?.gone) throw Object.assign(new Error('client closed the request'), { status: 499 });
  const session = driver.session({ database: config.neo4j.database, defaultAccessMode: neo4j.session.READ });
  if (request) request.running += 1;
  try {
    const started = Date.now();
    const result = await session.executeRead((tx) => tx.run(cypher, params), { timeout: timeoutMs, metadata: request ? { render: request.id } : {} });
    const elapsedMs = Date.now() - started;
    // Neo4j 5 can end a timed-out read as an empty stream instead of raising.
    if (result.records.length === 0 && elapsedMs >= timeoutMs * 0.95) {
      const err = new Error(`query timed out after ${elapsedMs} ms (limit ${timeoutMs} ms); the database may be busy`);
      err.code = 'Neo.ClientError.Transaction.TransactionTimedOut';
      throw err;
    }
    const graph = collectGraph(result.records);
    return { ...graph, meta: { records: result.records.length, elapsedMs } };
  } catch (err) {
    if (isTimeout(err) && !request?.gone) err.timeoutMs = timeoutMs;
    throw err;
  } finally {
    if (request) request.running -= 1;
    await session.close();
  }
};

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

const api = express.Router();

api.use((_req, res, next) => {
  const request = { id: randomUUID(), running: 0, gone: false };
  res.on('close', () => {
    if (res.writableFinished) return;
    request.gone = true;
    if (request.running) void terminateQueries(request.id);
  });
  requests.run(request, next);
});

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

api.get(
  '/health',
  wrap(async (_req, res) => {
    let server = null;
    let error = null;
    try {
      const info = await driver.getServerInfo({ database: config.neo4j.database });
      server = { agent: info.agent, address: info.address, protocolVersion: info.protocolVersion };
    } catch (err) {
      error = err.message;
    }
    res.status(error ? 503 : 200).json({ ok: !error, error, server, config: describeConfig() });
  }),
);

// Whole-graph totals live on `Stats` nodes written by the jobs service (server/jobs/index.mjs); a route only
// runs the aggregate itself when no node exists yet (fresh database, jobs service not deployed).
const readRowsPlain = (cypher, params) => readGraph(cypher, params).then((g) => g.rows);
const precomputedStats = (id) => readStats(readRowsPlain, id).catch((err) => {
  log(`stats ${id}: precomputed read failed, computing live: ${err.message}`);
  return null;
});

// Forwards a control request to the jobs service; null when none is configured.
const jobsRequest = async (method, pathname, body) => {
  if (!config.jobsUrl) return null;
  const response = await fetch(`${config.jobsUrl}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
};

const forwardToJobs = (method, pathname) =>
  wrap(async (req, res) => {
    const r = await jobsRequest(method, pathname, method === 'POST' ? req.body ?? {} : undefined);
    if (!r) return res.status(503).json({ error: 'no jobs service configured (RENDER_JOBS_URL); run server/jobs/index.mjs or call it directly', ids: STATS_IDS });
    res.status(r.status).json(r.payload);
  });

api.get(
  '/stats',
  wrap(async (_req, res) => {
    const stored = await precomputedStats('overview');
    if (stored) return res.json(stored);
    const started = Date.now();
    res.json({ ...(await overviewStats(readRowsPlain)), elapsedMs: Date.now() - started, computedAt: null, source: 'live' });
  }),
);

api.get(
  '/stats/status',
  wrap(async (_req, res) => {
    const stored = await readStatsAges(readRowsPlain);
    const jobs = await jobsRequest('GET', '/api/stats/status').catch((err) => ({ status: 503, payload: { error: err.message } }));
    res.json({ ids: STATS_IDS, stored, jobsUrl: config.jobsUrl || null, jobs: jobs?.payload ?? null });
  }),
);

api.post('/stats/refresh', forwardToJobs('POST', '/api/stats/refresh'));

// Suggestions are always partial: CONTAINS on the TEXT index (docker/queries.md), exact and prefix hits first.
// A query with `*` / `?` is a pattern instead, ranked by downloads.
// Names come from memory (names.mjs) once loaded; the queries below only serve the first seconds after a start.
const MATCH_RANK_MAX = 1000;
const searchCrates = async (input, limit) => {
  const text = String(input ?? '').trim();
  if (!text) return [];
  shared(() => crateNames.refresh(readRowsPlain)).catch((err) => log(`crate names: load failed: ${err.message}`));
  if (crateNames.ready && !hasWildcard(text)) return crateNames.suggest(text, limit);
  if (crateNames.ready) {
    const names = crateNames.match(text, MATCH_RANK_MAX + 1);
    const few = names.length <= MATCH_RANK_MAX;
    // Many matches: walking the downloads index finds the top few after a short prefix.
    return readGraph(
      few
        ? `MATCH (c:Crate) WHERE c.name IN $names RETURN c.name AS name ORDER BY coalesce(c.downloads, 0) DESC, c.name LIMIT $limit`
        : `MATCH (c:Crate) WHERE c.downloads IS NOT NULL WITH c ORDER BY c.downloads DESC WHERE c.name =~ $re RETURN c.name AS name LIMIT $limit`,
      { ...(few ? { names } : { re: wildcardRegex(text) }), limit: neo4j.int(limit) },
    ).then((g) => g.rows.map((r) => r.name));
  }
  if (hasWildcard(text)) {
    return readGraph(
      `MATCH (c:Crate) WHERE c.name =~ $re
       RETURN c.name AS name ORDER BY coalesce(c.downloads, 0) DESC, c.name LIMIT $limit`,
      { re: wildcardRegex(text), limit: neo4j.int(limit) },
    ).then((g) => g.rows.map((r) => r.name));
  }
  return readGraph(
    `MATCH (c:Crate) WHERE toLower(c.name) CONTAINS $q
     WITH c, toLower(c.name) AS lname
     RETURN c.name AS name
     ORDER BY lname = $q DESC, lname STARTS WITH $q DESC, size(c.name), c.name
     LIMIT $limit`,
    { q: text.toLowerCase(), limit: neo4j.int(limit) },
  ).then((g) => g.rows.map((r) => r.name));
};

// Plain input must name a crate exactly (case-insensitive); only a wildcard query picks the best
// (most-downloaded) match. The indexed lookup covers the typed and lowercase spellings; the
// case-insensitive scan only runs for names like `Inflector` typed in another case.
const resolveCrateName = async (input) => {
  const q = String(input ?? '').trim();
  if (!q) return null;
  if (hasWildcard(q)) return (await searchCrates(q, 1))[0] ?? null;
  const exact = await readGraph(`MATCH (c:Crate) WHERE c.name IN $names RETURN c.name AS name LIMIT 1`, { names: [...new Set([q, q.toLowerCase()])] });
  if (exact.rows.length) return exact.rows[0].name;
  if (crateNames.ready) return crateNames.fold(q);
  const folded = await readGraph(`MATCH (c:Crate) WHERE toLower(c.name) = $q RETURN c.name AS name LIMIT 1`, { q: q.toLowerCase() });
  return folded.rows[0]?.name ?? null;
};

/** 404 text for a name that did not resolve, pointing at the wildcard syntax. */
const noCrate = (q) =>
  hasWildcard(q) ? `no crate matches the pattern '${q}'` : `no crate named '${q}' (pick a suggestion, or use * for a pattern, e.g. ${q}*)`;

api.get(
  '/crates/search',
  wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const limit = clampLimit(req.query.limit, 20);
    if (!q) return res.json({ names: [] });
    res.json({ names: await searchCrates(q, limit) });
  }),
);

/** CALLS edges aggregated for one node: a popular crate is called by millions, so counts past this are a sample. */
const CALL_EDGES_MAX = 5000;

// Calls are too dense to draw, so collapse them to one edge per (Version, Crate).
const aggregatedInvokes = (fromId, toId, count, targets) => ({
  id: `agg:${fromId}->${toId}:INVOKES`,
  type: 'INVOKES',
  from: fromId,
  to: toId,
  properties: { count, targets, aggregated: true },
});

api.get(
  '/graph/crate/:name',
  wrap(async (req, res) => {
    const requested = String(req.params.name);
    const name = await resolveCrateName(requested);
    if (!name) {
      return res.status(404).json({ error: noCrate(requested) });
    }
    const allVersions = req.query.versions === 'all';
    const deps = req.query.deps !== 'false';
    const invokes = req.query.invokes !== 'false';
    const dependents = req.query.dependents === 'true';
    const limit = neo4j.int(Math.min(clampLimit(req.query.limit, 100), 500));
    const callEdges = neo4j.int(CALL_EDGES_MAX);

    // db.rs creates (Crate)-[:VERSION_OF]->(Version) but the README says the reverse.
    const g = await readGraph(
      `MATCH (c:Crate {name: $name})
       OPTIONAL MATCH (c)-[:VERSION_OF]-(v:Version)
       WITH c, v
       ORDER BY coalesce(v.latest, false) DESC,
                v.semver_major DESC, v.semver_minor DESC, v.semver_patch DESC,
                coalesce(v.semver_pre, '') = '' DESC, v.version DESC
       WITH c, collect(v) AS vs
       WITH c, CASE WHEN $all THEN vs[0..$limit] ELSE vs[0..1] END AS vs
       UNWIND (CASE WHEN size(vs) = 0 THEN [null] ELSE vs END) AS v
       OPTIONAL MATCH (c)-[vo:VERSION_OF]-(v)
       CALL {
         WITH v
         OPTIONAL MATCH (v)-[d:DEPENDS_ON]->(dc:Crate) WHERE $deps
         RETURN collect({d: d, dc: dc})[0..$limit] AS depsList
       }
       CALL {
         WITH v
         OPTIONAL MATCH (v)-[:HAS_FN]->(:Fn)-[k:CALLS]->(s:Symbol) WHERE $invokes
         WITH k, s LIMIT $callEdges
         OPTIONAL MATCH (s)-[:IN]->(ic:Crate)
         WITH ic, count(k) AS n, collect(DISTINCT s.name)[0..10] AS targets
         WHERE ic IS NOT NULL
         WITH ic, n, targets ORDER BY n DESC
         RETURN collect({ic: ic, n: n, targets: targets})[0..$limit] AS invList
       }
       RETURN c, v, vo, depsList, invList`,
      { name, limit, callEdges, all: allVersions, deps, invokes },
    );

    if (g.nodes.length === 0) {
      return res.status(404).json({ error: `crate '${name}' not found` });
    }
    g.meta.resolvedName = name;

    for (const row of g.rows) {
      if (!row.v) continue;
      for (const inv of row.invList ?? []) {
        if (inv.ic) g.rels.push(aggregatedInvokes(row.v.id, inv.ic.id, inv.n, inv.targets));
      }
    }

    if (dependents) {
      const dep = await readGraph(
        `MATCH (c:Crate {name: $name})<-[d:DEPENDS_ON]-(v:Version)
         WITH c, d, v LIMIT $limit
         OPTIONAL MATCH (v)-[vo:VERSION_OF]-(vc:Crate)
         RETURN c, d, v, vo, vc`,
        { name, limit },
      );
      mergeInto(g, dep);
    }

    res.json(stripRows(g));
  }),
);

// Default view: see server/overview.mjs. `parts` = deps,versions,calls,dependents; `version` + `from=version`
// hangs the edges off that version node; `skip` pages versions / dependents; `root=1` marks the layout root.
api.get(
  '/graph/overview/:name',
  wrap(async (req, res) => {
    const requested = String(req.params.name);
    const name = await resolveCrateName(requested);
    if (!name) return res.status(404).json({ error: noCrate(requested) });
    const g = await crateOverview(readGraph, neo4j.int, {
      name,
      parts: req.query.parts,
      limit: req.query.limit,
      skip: req.query.skip,
      version: req.query.version,
      from: req.query.from,
      root: req.query.root === '1' || req.query.root === 'true',
    });
    if (!g) return res.status(404).json({ error: `crate '${name}' not found` });
    res.json(g);
  }),
);

api.post(
  '/graph/expand',
  wrap(async (req, res) => {
    const { id, direction = 'both', types = [], limit } = req.body ?? {};
    if (typeof id !== 'string' || !id) return res.status(400).json({ error: 'id (elementId) is required' });
    const allowed = ['VERSION_OF', 'DEPENDS_ON', 'INVOKES', 'OWNS', 'PUBLISHED'];
    const requested = Array.isArray(types) && types.length ? types.filter((t) => allowed.includes(t)) : allowed;
    const plain = requested.filter((t) => t !== 'INVOKES');
    const cap = neo4j.int(Math.min(clampLimit(limit, 100), 500));
    const arrow = (body) => (direction === 'out' ? `-[${body}]->` : direction === 'in' ? `<-[${body}]-` : `-[${body}]-`);

    const g = plain.length
      ? await readGraph(
          `MATCH (n) WHERE elementId(n) = $id
           MATCH (n)${arrow(`r:${plain.join('|')}`)}(m)
           RETURN n, r, m LIMIT $limit`,
          { id, limit: cap },
        )
      : { nodes: [], rels: [], rows: [], meta: { records: 0, elapsedMs: 0 } };

    if (requested.includes('INVOKES')) {
      const inv = await readGraph(
        `MATCH (n) WHERE elementId(n) = $id
         CALL {
           WITH n
           MATCH (n:Version)-[:HAS_FN]->(:Fn)-[k:CALLS]->(s:Symbol)-[:IN]->(m:Crate) WHERE $out
           WITH m, k, s LIMIT $callEdges
           RETURN m, true AS outgoing, count(k) AS cnt, collect(DISTINCT s.name)[0..10] AS targets
           UNION
           WITH n
           MATCH (n:Crate)<-[:IN]-(s:Symbol)<-[k:CALLS]-(:Fn)<-[:HAS_FN]-(m:Version) WHERE $in
           WITH m, k, s LIMIT $callEdges
           RETURN m, false AS outgoing, count(k) AS cnt, collect(DISTINCT s.name)[0..10] AS targets
         }
         WITH n, m, outgoing, cnt, targets ORDER BY cnt DESC
         RETURN n, m, outgoing, cnt, targets LIMIT $limit`,
        { id, limit: cap, callEdges: neo4j.int(CALL_EDGES_MAX), out: direction !== 'in', in: direction !== 'out' },
      );
      for (const row of inv.rows) {
        const [from, to] = row.outgoing ? [row.n.id, row.m.id] : [row.m.id, row.n.id];
        inv.rels.push(aggregatedInvokes(from, to, row.cnt, row.targets));
      }
      mergeInto(g, inv);
    }
    res.json(stripRows(g));
  }),
);

// Deps view (server/deps.mjs): a bounded tree around one crate. `direction=out` walks dependencies of the
// latest version (`mode=latest`, `kinds=normal,build,dev`, `optional=1` to include optional ones) or of any
// version (`mode=any`, the Map's LOD_DEP edges); `direction=in` walks dependents. `limit` is a node budget.
const readRowsDeps = (cypher, params) => readGraph(cypher, params, { timeoutMs: config.depsTimeoutMs }).then((g) => g.rows);

const depsOptions = (query) => ({
  ...parseDepsQuery(query, config),
  dependentsOf: lodIndex ? (name, limit) => lodIndex.dependentsOf(name, limit) : null,
});

api.get(
  '/deps/tree',
  wrap(async (req, res) => {
    const input = String(req.query.crate ?? '').trim();
    if (!input) return res.status(400).json({ error: 'crate is required' });
    const name = await resolveCrateName(input);
    if (!name) return res.status(404).json({ error: noCrate(input) });
    const tree = await depsTree(readRowsDeps, name, depsOptions(req.query));
    if (!tree) return res.status(404).json({ error: `no crate named '${name}'` });
    res.json({ ...tree, meta: { ...tree.meta, resolvedName: name, query: input } });
  }),
);

api.get(
  '/deps/expand',
  wrap(async (req, res) => {
    const name = String(req.query.crate ?? '').trim();
    if (!name) return res.status(400).json({ error: 'crate is required' });
    const part = await depsExpand(readRowsDeps, name, depsOptions(req.query));
    if (!part) return res.status(404).json({ error: `no crate named '${name}'` });
    res.json(part);
  }),
);

// Callers view (server/callers.mjs): one search box, then callers aggregated per crate. Both are cached across
// requests, so they run outside the request that asked first.
const readCallers = (cap) => (cypher, params) => shared(() => (cap > DEFAULT_FN_CAP ? readRowsDeps : readRowsPlain)(cypher, params));
const readShared = (cypher, params) => shared(() => readRowsPlain(cypher, params));

api.get(
  '/symbols/search',
  wrap(async (req, res) => {
    res.json(await searchSymbols(readShared, neo4j.int, String(req.query.q ?? ''), { limit: Math.min(clampLimit(req.query.limit, 30), 100) }));
  }),
);

api.get(
  '/symbols/resolve',
  wrap(async (req, res) => {
    res.json(await resolveSymbol(readRowsPlain, neo4j.int, String(req.query.q ?? '')));
  }),
);

// Paged: `offset`, `limit` (<= 500), `sort`, `desc`, `filter` (caller crate name or pattern) over an
// aggregate cached per (fn, versions, local, cap); function names only for the page's crates.
api.get(
  '/symbols/callers',
  wrap(async (req, res) => {
    const opts = parseCallersQuery(req.query);
    if (!opts.name) return res.status(400).json({ error: 'fn is required' });
    const result = await callersPage(readCallers(opts.cap), neo4j.int, opts);
    if (!result.target.crate && !result.meta.allCrates) {
      const home = await symbolHome(readRowsPlain, opts.name);
      if (!home) return res.status(404).json({ error: `no function named '${opts.name}' in the call graph (calls are only recorded from crate versions painter has exported)` });
      result.target.crate = home.crate;
      result.meta.total = home.calls;
      result.meta.definitions = home.definitions;
    }
    res.json(result);
  }),
);

// Caller crate names for the Callers filter hints (`q` partial), off the same cached aggregate.
api.get(
  '/symbols/callers/crates',
  wrap(async (req, res) => {
    const opts = parseCallersQuery(req.query);
    if (!opts.name) return res.status(400).json({ error: 'fn is required' });
    res.json(await callerCrateNames(readCallers(opts.cap), neo4j.int, opts, { limit: clampLimit(req.query.limit, 12) }));
  }),
);

api.get(
  '/symbols/callees',
  wrap(async (req, res) => {
    const name = String(req.query.fn ?? '').trim();
    if (!name) return res.status(400).json({ error: 'fn is required' });
    res.json(
      await calleesOf(readRowsPlain, neo4j.int, {
        name,
        crate: String(req.query.crate ?? '').trim() || null,
        version: String(req.query.version ?? '').trim() || null,
      }),
    );
  }),
);

/** Versions offered in a picker, newest first (a few generated crates have thousands). */
const VERSIONS_MAX = 1000;

api.get(
  '/crates/:name/versions',
  wrap(async (req, res) => {
    const g = await readGraph(
      `MATCH (c:Crate {name: $name})-[:VERSION_OF]-(v:Version)
       RETURN v.version AS version, coalesce(v.latest, false) AS latest, EXISTS { (v)-[:HAS_FN]->() } AS exported
       ORDER BY v.semver_major DESC, v.semver_minor DESC, v.semver_patch DESC, coalesce(v.semver_pre, '') = '' DESC, v.version DESC
       LIMIT $limit`,
      { name: String(req.params.name), limit: neo4j.int(VERSIONS_MAX) },
    );
    res.json({ versions: g.rows });
  }),
);

let lodIndex = null;
let lodLoading = null;
let lodLoadError = null;

const loadLodIndex = () => {
  if (lodLoading) return lodLoading;
  lodLoadError = null;
  const started = Date.now();
  log('lod index: loading');
  lodLoading = LodIndex.load(driver, config.neo4j.database, { timeoutMs: config.lod.timeoutMs, cachePath: config.lod.cachePath || null, log })
    .then((idx) => {
      lodIndex = idx;
      log(idx ? `lod index: ${idx.count.toLocaleString()} crates, ${idx.edgeCount.toLocaleString()} edges in ${Date.now() - started} ms` : 'lod index: no build in database');
      return idx;
    })
    .catch((err) => {
      lodLoadError = err.message;
      log(`lod index: load failed: ${err.message}`);
      throw err;
    })
    .finally(() => {
      lodLoading = null;
    });
  return lodLoading;
};

const lodJobs = createLodJobs({
  config,
  log,
  onFinished: () => {
    lodIndex = null;
    loadLodIndex().catch(() => undefined);
  },
});

const readRows = (cypher, params) => readGraph(cypher, params).then((g) => g.rows);
/** Label scan of every version; under import load it can exceed the default timeout. */
const readRowsSlow = (cypher, params) => readGraph(cypher, params, { timeoutMs: config.depsTimeoutMs }).then((g) => g.rows);
const unsafeScope = (v) => (v === 'all' ? 'all' : 'latest');
const unsafeTri = (v) => (v === 'yes' || v === 'no' ? v : 'any');
const nonNegInt = (v, fallback = 0) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** Rows per page of a table; the client loads more with `offset`. */
const pageLimit = (v) => Math.min(clampLimit(v, 50), 500);

/** Bounds of a version board: the crates it ranks (match.mjs), and the long timeout only when that is every crate. */
const boardSource = (query, scope, indexed = false) => {
  const pool = indexed && !query.pool ? null : parsePool(query.pool, scope);
  shared(() => crateNames.refresh(readRowsPlain)).catch((err) => log(`crate names: load failed: ${err.message}`));
  return { read: pool === null && !indexed ? readRowsSlow : readRows, bounds: { scope, pool, names: crateNames } };
};

/** Live fallback when no `Stats` node exists: aggregates every version in scope (seconds for `all`), so cache it. */
const unsafeStatsCache = new Map();
const UNSAFE_STATS_TTL_MS = 60_000;

api.get(
  '/unsafe/stats',
  wrap(async (req, res) => {
    const scope = unsafeScope(req.query.scope);
    const stored = await precomputedStats(`unsafe:${scope}`);
    if (stored) return res.json({ ...stored, cached: true });
    const hit = unsafeStatsCache.get(scope);
    if (hit && Date.now() - hit.at < UNSAFE_STATS_TTL_MS) return res.json({ ...hit.value, cached: true });
    const started = Date.now();
    const value = { ...(await unsafeStats(readRowsSlow, scope)), elapsedMs: Date.now() - started, computedAt: null, source: 'live' };
    unsafeStatsCache.set(scope, { at: Date.now(), value });
    res.json({ ...value, cached: false });
  }),
);

api.get(
  '/unsafe/top',
  wrap(async (req, res) => {
    const started = Date.now();
    const sort = Object.hasOwn(UNSAFE_SORTS, String(req.query.sort)) ? String(req.query.sort) : 'total';
    const scope = unsafeScope(req.query.scope);
    const desc = req.query.dir !== 'asc';
    const unfiltered = ['forbids', 'build'].every((k) => unsafeTri(req.query[k]) === 'any') && !nonNegInt(req.query.minLines) && !req.query.q;
    // The unfiltered most-unsafe order walks idx_unsafe_total and stops at the page, so it can rank every crate.
    const { read, bounds } = boardSource(req.query, scope, sort === 'total' && desc && unfiltered);
    const { pool, ...result } = await unsafeTop(read, {
      ...bounds,
      sort,
      desc,
      q: String(req.query.q ?? '').trim(),
      forbids: unsafeTri(req.query.forbids),
      build: unsafeTri(req.query.build),
      minLines: nonNegInt(req.query.minLines),
      minUnsafe: nonNegInt(req.query.minUnsafe),
      limit: pageLimit(req.query.limit),
      offset: nonNegInt(req.query.offset),
    });
    res.json({ ...result, meta: { elapsedMs: Date.now() - started, sort, scope, pool } });
  }),
);

api.get(
  '/unsafe/crate/:name',
  wrap(async (req, res) => {
    const name = String(req.params.name);
    res.json({ name, versions: await unsafeCrate(readRows, name) });
  }),
);

api.get(
  '/unsafe/deps',
  wrap(async (req, res) => {
    const crate = String(req.query.crate ?? '').trim();
    if (!crate) return res.status(400).json({ error: 'crate is required' });
    const started = Date.now();
    const result = await unsafeDeps(readRows, {
      crate,
      version: String(req.query.version ?? '').trim() || null,
      depth: nonNegInt(req.query.depth, 2) || 1,
      limit: pageLimit(req.query.limit),
    });
    if (!result) return res.status(404).json({ error: `no ${req.query.version ? `version ${req.query.version}` : 'latest version'} of crate '${crate}'` });
    res.json({ ...result, meta: { elapsedMs: Date.now() - started } });
  }),
);

const metaStatsCache = new Map();
const META_STATS_TTL_MS = 60_000;

/** One run per key at a time, kept going when the client that asked first leaves: others wait for the same result. */
const computing = new Map();
const computeOnce = (key, fn) => {
  if (!computing.has(key)) computing.set(key, shared(fn).finally(() => computing.delete(key)));
  return computing.get(key);
};

const cachedStats = (key, fn) =>
  wrap(async (req, res) => {
    const scope = unsafeScope(req.query.scope);
    const cacheKey = `${key}:${scope}`;
    const stored = await precomputedStats(cacheKey);
    if (stored) return res.json({ ...stored, cached: true });
    const hit = metaStatsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < META_STATS_TTL_MS) return res.json({ ...hit.value, cached: true });
    const started = Date.now();
    const value = { ...(await computeOnce(cacheKey, () => fn(readRowsSlow, scope))), elapsedMs: Date.now() - started, computedAt: null, source: 'live' };
    metaStatsCache.set(cacheKey, { at: Date.now(), value });
    res.json({ ...value, cached: false });
  });

const sortKey = (sorts, requested, fallback) => (Object.hasOwn(sorts, String(requested)) ? String(requested) : fallback);

api.get('/build/stats', cachedStats('build', buildStats));

api.get(
  '/build/top',
  wrap(async (req, res) => {
    const started = Date.now();
    const sort = sortKey(BUILD_SORTS, req.query.sort, 'lines');
    const scope = unsafeScope(req.query.scope);
    const { read, bounds } = boardSource(req.query, scope);
    const { pool, ...result } = await buildTop(read, {
      ...bounds,
      sort,
      desc: req.query.dir !== 'asc',
      q: String(req.query.q ?? '').trim(),
      links: unsafeTri(req.query.links),
      link: String(req.query.link ?? '').trim(),
      custom: unsafeTri(req.query.custom),
      minLines: nonNegInt(req.query.minLines),
      limit: pageLimit(req.query.limit),
      offset: nonNegInt(req.query.offset),
    });
    res.json({ ...result, meta: { elapsedMs: Date.now() - started, sort, scope, pool } });
  }),
);

const LINKS_MAX = 5000;

api.get(
  '/build/links',
  wrap(async (req, res) => {
    const started = Date.now();
    const scope = unsafeScope(req.query.scope);
    // Every version that declares `links`, whatever the limit: aggregated once, then sliced.
    const { all } = await cachedRegistry(`links:${scope}`, async (read) => ({ all: await buildLinks(read, scope, LINKS_MAX) }));
    const rows = all.slice(0, Math.min(clampLimit(req.query.limit, 50), LINKS_MAX));
    res.json({ rows, meta: { elapsedMs: Date.now() - started } });
  }),
);

api.get(
  '/build/crate/:name',
  wrap(async (req, res) => {
    const name = String(req.params.name);
    res.json({ name, versions: await buildCrate(readRows, name) });
  }),
);

api.get('/native/stats', cachedStats('native', nativeStats));

const NATIVE_LANGS = new Set(['c', 'c++', 'objc', 'asm']);

api.get(
  '/native/top',
  wrap(async (req, res) => {
    const started = Date.now();
    const sort = sortKey(NATIVE_SORTS, req.query.sort, 'lines');
    const scope = unsafeScope(req.query.scope);
    const lang = String(req.query.lang ?? '').trim().toLowerCase();
    const { read, bounds } = boardSource(req.query, scope);
    const { pool, ...result } = await nativeTop(read, {
      ...bounds,
      sort,
      desc: req.query.dir !== 'asc',
      q: String(req.query.q ?? '').trim(),
      vendored: unsafeTri(req.query.vendored),
      prebuilt: unsafeTri(req.query.prebuilt),
      lang: NATIVE_LANGS.has(lang) ? lang : '',
      minLines: nonNegInt(req.query.minLines),
      limit: pageLimit(req.query.limit),
      offset: nonNegInt(req.query.offset),
    });
    res.json({ ...result, meta: { elapsedMs: Date.now() - started, sort, scope, pool } });
  }),
);

api.get(
  '/native/crate/:name',
  wrap(async (req, res) => {
    const name = String(req.params.name);
    res.json({ name, versions: await nativeCrate(readRows, name) });
  }),
);

api.get('/diffs/stats', cachedStats('diffs', diffStats));

api.get(
  '/diffs/top',
  wrap(async (req, res) => {
    const started = Date.now();
    const sort = sortKey(DIFF_SORTS, req.query.sort, 'churn');
    const scope = unsafeScope(req.query.scope);
    const firsts = ['exclude', 'include', 'only'].includes(String(req.query.firsts)) ? String(req.query.firsts) : 'exclude';
    const { read, bounds } = boardSource(req.query, scope);
    const { pool, ...result } = await diffTop(read, {
      ...bounds,
      sort,
      desc: req.query.dir !== 'asc',
      q: String(req.query.q ?? '').trim(),
      firsts,
      approximate: unsafeTri(req.query.approximate),
      minChurn: nonNegInt(req.query.minChurn),
      limit: pageLimit(req.query.limit),
      offset: nonNegInt(req.query.offset),
    });
    res.json({ ...result, meta: { elapsedMs: Date.now() - started, sort, scope, pool, firsts } });
  }),
);

api.get(
  '/diffs/crate/:name',
  wrap(async (req, res) => {
    const name = String(req.params.name);
    res.json({ name, versions: await diffCrate(readRows, name) });
  }),
);

api.get(
  '/diffs/version',
  wrap(async (req, res) => {
    const crate = String(req.query.crate ?? '').trim();
    const version = String(req.query.version ?? '').trim();
    if (!crate || !version) return res.status(400).json({ error: 'crate and version are required' });
    const result = await diffVersion(readRows, { crate, version });
    if (!result) return res.status(404).json({ error: `no version ${version} of crate '${crate}'` });
    res.json(result);
  }),
);

// Leaderboards and coverage stats aggregate whole relationship types, hence cached.

const REGISTRY_CACHE_TTL_MS = 10 * 60_000;
const registryCache = new Map();

// `statsId` names the precomputed payload (stats.mjs) to prefer; the live path is the fallback.
const cachedRegistry = async (key, fn, statsId = null) => {
  if (statsId) {
    const stored = await precomputedStats(statsId);
    if (stored) return { ...stored, cached: true };
  }
  const hit = registryCache.get(key);
  if (hit && Date.now() - hit.at < REGISTRY_CACHE_TTL_MS) return { ...hit.value, cached: true };
  const started = Date.now();
  const value = { ...(await computeOnce(`registry:${key}`, () => fn(readRowsSlow))), elapsedMs: Date.now() - started, computedAt: null, source: 'live' };
  registryCache.set(key, { at: Date.now(), value });
  return { ...value, cached: false };
};

api.get(
  '/registry/stats',
  wrap(async (_req, res) => {
    res.json(await cachedRegistry('stats', registryStats, 'registry'));
  }),
);

api.get(
  '/publishers/search',
  wrap(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return res.json({ users: [], teams: [] });
    res.json(await searchUsers(readRows, q, clampLimit(req.query.limit, 20)));
  }),
);

api.get(
  '/publishers/user/:login',
  wrap(async (req, res) => {
    const started = Date.now();
    const login = String(req.params.login).trim();
    const profile = await userProfile(readRows, login, Math.min(PROFILE_CRATES_MAX, nonNegInt(req.query.limit) || PROFILE_CRATES));
    if (!profile) return res.status(404).json({ error: `no user or team with login '${login}'` });
    res.json({ ...profile, meta: { elapsedMs: Date.now() - started } });
  }),
);

api.get(
  '/publishers/leaderboards',
  wrap(async (_req, res) => {
    res.json(await cachedRegistry('leaderboards', (read) => publisherLeaderboards(read, 100), 'leaderboards'));
  }),
);

const releaseArgs = (query) => {
  const kind = query.kind === 'crates' ? 'crates' : 'versions';
  const sources = RELEASE_SOURCES[kind];
  const source = sources.includes(String(query.source)) ? String(query.source) : sources[0];
  return { kind, source, ...dateRange(query.from, query.to, kind === 'crates' ? 30 : 7) };
};

api.get(
  '/releases',
  wrap(async (req, res) => {
    const started = Date.now();
    const args = releaseArgs(req.query);
    const sort = RELEASE_SORTS.includes(String(req.query.sort)) ? String(req.query.sort) : 'date';
    const result = await releases(readRows, {
      ...args,
      names: crateNames,
      sort,
      desc: req.query.dir !== 'asc',
      q: String(req.query.q ?? '').trim(),
      minDownloads: nonNegInt(req.query.minDownloads),
      limit: pageLimit(req.query.limit),
      offset: nonNegInt(req.query.offset),
    });
    const { scan, ...page } = result;
    res.json({ ...page, meta: { ...args, sort, scan, elapsedMs: Date.now() - started } });
  }),
);

api.get(
  '/releases/histogram',
  wrap(async (req, res) => {
    const args = releaseArgs(req.query);
    res.json(await cachedRegistry(`hist:${args.kind}:${args.source}:${args.from}:${args.to}`, (read) => releasesHistogram(read, args)));
  }),
);

const topN = (v) => Math.min(20_000, Math.max(100, nonNegInt(v, 1000) || 1000));

api.get(
  '/supply/bus-factor',
  wrap(async (req, res) => {
    const started = Date.now();
    const top = topN(req.query.top);
    const result = await busFactor(readRowsSlow, { top, limit: pageLimit(req.query.limit), offset: nonNegInt(req.query.offset) });
    res.json({ ...result, meta: { top, elapsedMs: Date.now() - started } });
  }),
);

api.get(
  '/supply/owner-additions',
  wrap(async (req, res) => {
    const started = Date.now();
    const since = parseInstant(req.query.since, new Date(Date.now() - 180 * 86_400_000).toISOString());
    const self = req.query.self === 'include' ? 'include' : 'exclude';
    const minDownloads = nonNegInt(req.query.minDownloads, 100_000);
    const result = await ownerAdditions(readRowsSlow, { since, minDownloads, self, limit: pageLimit(req.query.limit), offset: nonNegInt(req.query.offset) });
    res.json({ ...result, meta: { since, minDownloads, self, elapsedMs: Date.now() - started } });
  }),
);

api.get(
  '/supply/new-uploaders',
  wrap(async (req, res) => {
    const started = Date.now();
    const top = topN(req.query.top);
    const result = await newUploaders(readRowsSlow, { top, limit: pageLimit(req.query.limit), offset: nonNegInt(req.query.offset) });
    res.json({ ...result, meta: { top, elapsedMs: Date.now() - started } });
  }),
);

api.get(
  '/registry/crate/:name',
  wrap(async (req, res) => {
    const name = String(req.params.name);
    const result = await crateRegistry(readRows, name);
    if (!result) return res.status(404).json({ error: `crate '${name}' not found` });
    res.json(result);
  }),
);

api.get(
  '/registry/version',
  wrap(async (req, res) => {
    const crate = String(req.query.crate ?? '').trim();
    const version = String(req.query.version ?? '').trim();
    if (!crate || !version) return res.status(400).json({ error: 'crate and version are required' });
    const result = await versionPublisher(readRows, { crate, version });
    if (!result) return res.status(404).json({ error: `no version ${version} of crate '${crate}'` });
    res.json(result);
  }),
);

const requireLod = async (res) => {
  if (lodIndex) return lodIndex;
  if (!lodLoading) loadLodIndex().catch(() => undefined);
  const running = lodJobs.status().running;
  res.status(503).json({
    error: lodLoadError
      ? `LOD index failed to load: ${lodLoadError}`
      : running
        ? `LOD ${running.kind} in progress (${running.phase})`
        : lodLoading
          ? 'LOD index is loading'
          : 'no LOD build exists; POST /api/lod/rebuild first',
    loading: Boolean(lodLoading),
    running,
  });
  return null;
};

api.get(
  '/lod/viewport',
  wrap(async (req, res) => {
    const idx = await requireLod(res);
    if (!idx) return;
    const num = (k) => Number.parseFloat(req.query[k]);
    const bbox = { x0: num('x0'), y0: num('y0'), x1: num('x1'), y1: num('y1') };
    if (![bbox.x0, bbox.y0, bbox.x1, bbox.y1].every(Number.isFinite)) {
      Object.assign(bbox, { x0: idx.bounds.minX, y0: idx.bounds.minY, x1: idx.bounds.maxX, y1: idx.bounds.maxY });
    }
    const budget = Math.max(10, Math.min(Number.parseInt(req.query.budget ?? '', 10) || config.lod.budget, 5000));
    const minCell = Math.max(0, Number.parseFloat(req.query.minCell ?? '') || 0);
    const maxRels = Math.max(0, Math.min(Number.parseInt(req.query.maxRels ?? '', 10) || budget, 5000));
    res.json(idx.viewport(bbox, { budget, maxRels, minCell }));
  }),
);

api.get(
  '/lod/locate',
  wrap(async (req, res) => {
    const idx = await requireLod(res);
    if (!idx) return;
    const name = String(req.query.name ?? '').trim();
    const hit = idx.locate(name);
    if (!hit) return res.status(404).json({ error: hasWildcard(name) ? `no crate on the map matches '${name}'` : `no crate named '${name}' on the map (pick a suggestion, or use * for a pattern, e.g. ${name}*)` });
    res.json(hit);
  }),
);

// The crate's most important direct dependencies and dependents, from the in-memory index (no database query).
api.get(
  '/lod/neighbours',
  wrap(async (req, res) => {
    const idx = await requireLod(res);
    if (!idx) return;
    const name = String(req.query.name ?? '').trim();
    const hit = idx.neighbours(name, clampLimit(req.query.limit, 30));
    if (!hit) return res.status(404).json({ error: hasWildcard(name) ? `no crate on the map matches '${name}'` : `no crate named '${name}' on the map (pick a suggestion, or use * for a pattern, e.g. ${name}*)` });
    res.json(hit);
  }),
);

// Largest communities with centroid, hull, and dominant crates; computed once when the index loads.
api.get(
  '/lod/communities',
  wrap(async (_req, res) => {
    const idx = await requireLod(res);
    if (!idx) return;
    res.json({ communities: idx.communities, total: idx.communityCount });
  }),
);

api.get(
  '/lod/search',
  wrap(async (req, res) => {
    const idx = await requireLod(res);
    if (!idx) return;
    const q = String(req.query.q ?? '').trim();
    res.json({ names: q ? idx.search(q, clampLimit(req.query.limit, 20)) : [] });
  }),
);

// Count store minus an index scan: `lod_x IS NULL` has no index and read every crate (20 s cold) per status poll.
let unpositionedCache = { at: 0, n: null };
const unpositionedCrates = async () => {
  if (Date.now() - unpositionedCache.at < 60_000) return unpositionedCache.n;
  const g = await readGraph(`CALL { MATCH (c:Crate) RETURN count(c) AS total } CALL { MATCH (c:Crate) WHERE c.lod_x IS NOT NULL RETURN count(c) AS placed } RETURN total - placed AS n`);
  unpositionedCache = { at: Date.now(), n: g.rows[0]?.n ?? null };
  return unpositionedCache.n;
};

api.get(
  '/lod/status',
  wrap(async (_req, res) => {
    const meta = (await readGraph(`MATCH (m:LodMeta {id: 'default'}) RETURN properties(m) AS m`)).rows[0]?.m ?? null;
    const unpositioned = await unpositionedCrates();
    // A build run elsewhere (CLI, another instance) changes built_at.
    const dbBuiltAt = meta?.built_at ? String(meta.built_at) : null;
    const idxBuiltAt = lodIndex?.meta?.built_at ? String(lodIndex.meta.built_at) : null;
    // With a jobs service the worker runs there; its status is what the UI's Rebuild/Update buttons reflect.
    const remote = await jobsRequest('GET', '/api/lod/status').catch((err) => ({ status: 503, payload: { error: err.message } }));
    const jobStatus = remote && remote.status === 200 ? remote.payload : lodJobs.status();
    if (!lodLoading && !jobStatus.running && ((lodIndex && dbBuiltAt !== idxBuiltAt) || (!lodIndex && dbBuiltAt))) {
      log(`lod index: build changed (${idxBuiltAt} -> ${dbBuiltAt}), reloading`);
      loadLodIndex().catch(() => undefined);
    }
    res.json({
      ...jobStatus,
      jobsUrl: config.jobsUrl || null,
      jobsError: remote && remote.status !== 200 ? remote.payload?.error ?? `jobs service returned ${remote.status}` : null,
      meta,
      unpositionedCrates: unpositioned,
      index: lodIndex ? lodIndex.status() : null,
      indexLoading: Boolean(lodLoading),
      indexError: lodLoadError,
      config: describeConfig().lod,
    });
  }),
);

api.post(
  '/lod/rebuild',
  wrap(async (req, res) => {
    const remote = await jobsRequest('POST', '/api/lod/rebuild', req.body ?? {});
    if (remote) return res.status(remote.status).json(remote.payload);
    const iterations = Number.parseInt(req.body?.iterations ?? '', 10);
    res.status(202).json(
      lodJobs.rebuild({
        ...(Number.isFinite(iterations) && iterations > 0 ? { iterations } : {}),
        reuseEdges: req.body?.reuseEdges === true,
        resume: req.body?.resume === true,
      }),
    );
  }),
);

api.post(
  '/lod/update',
  wrap(async (req, res) => {
    const remote = await jobsRequest('POST', '/api/lod/update', req.body ?? {});
    if (remote) return res.status(remote.status).json(remote.payload);
    res.status(202).json(lodJobs.update());
  }),
);

api.get(
  '/node/:id',
  wrap(async (req, res) => {
    const g = await readGraph(`MATCH (n) WHERE elementId(n) = $id RETURN n`, { id: req.params.id });
    if (!g.nodes.length) return res.status(404).json({ error: 'not found' });
    res.json(g.nodes[0]);
  }),
);

api.post(
  '/cypher',
  wrap(async (req, res) => {
    if (!config.allowCypher) return res.status(403).json({ error: 'ad-hoc Cypher is disabled (RENDER_ALLOW_CYPHER=false)' });
    const { query, params = {} } = req.body ?? {};
    if (typeof query !== 'string' || !query.trim()) return res.status(400).json({ error: 'query is required' });
    if (params && typeof params !== 'object') return res.status(400).json({ error: 'params must be an object' });
    const g = await readGraph(query, params);
    if (g.rows.length > config.neo4j.maxRows) {
      g.rows = g.rows.slice(0, config.neo4j.maxRows);
      g.meta.truncated = true;
    }
    res.json(g);
  }),
);

const mergeInto = (target, source) => {
  const nodeIds = new Set(target.nodes.map((n) => n.id));
  const relIds = new Set(target.rels.map((r) => r.id));
  for (const n of source.nodes) if (!nodeIds.has(n.id)) target.nodes.push(n);
  for (const r of source.rels) if (!relIds.has(r.id)) target.rels.push(r);
  target.meta.records += source.meta.records;
  target.meta.elapsedMs += source.meta.elapsedMs;
};

const stripRows = ({ nodes, rels, meta }) => ({ nodes, rels, meta });

app.use('/api', api);

// eslint-disable-next-line no-unused-vars
app.use('/api', (err, _req, res, _next) => {
  if (res.destroyed) return;
  const status =
    err.status && Number.isInteger(err.status)
      ? err.status
      : err.type === 'entity.parse.failed'
      ? 400
      : isTimeout(err)
        ? 504
        : err.code?.startsWith('Neo.ClientError')
          ? 400
          : 500;
  log(`api error ${status}: ${err.code ?? ''} ${err.message}`);
  // The driver's own text for a timeout ("retry your operation") says neither what happened nor what helps.
  const error = err.timeoutMs ? `the database did not answer within ${Math.round(err.timeoutMs / 1000)} s; retry (the second read is faster) or narrow the query` : err.message;
  res.status(status).json({ error, code: err.code ?? null });
});

// In development Vite serves the frontend and proxies /api, so dist may not exist.
if (existsSync(distDir)) {
  app.use(express.static(distDir, { index: 'index.html', maxAge: '1h' }));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
} else {
  app.get('/', (_req, res) =>
    res
      .status(200)
      .type('text/plain')
      .send('painter-render API is up, but no frontend build found. Run `npm run build` or use `npm run dev`.\n'),
  );
}

log('starting with config', JSON.stringify(describeConfig()));

const server = app.listen(config.port, config.host, () => {
  log(`listening on http://${config.host}:${config.port}`);
});

// The compose stack may start the database slower than this container; /api/health reports the real state.
waitForNeo4j(driver, config, log)
  .then(() => {
    const loadNames = () => crateNames.refresh(readRowsPlain).catch((err) => log(`crate names: load failed: ${err.message}`));
    void loadNames().then(() => crateNames.ready && log(`crate names: ${crateNames.names.length.toLocaleString()} in memory`));
    if (config.jobsUrl) return log(`stats: served from Stats nodes, refreshes forwarded to ${config.jobsUrl}`);
    // Label scan of every version (tens of seconds under import load): warm the cache for the first Publishers visit.
    cachedRegistry('stats', registryStats, 'registry')
      .then((s) => log(`registry stats ${s.source === 'precomputed' ? 'precomputed at ' + s.computedAt : 'warmed in ' + s.elapsedMs + ' ms'}`))
      .catch((err) => log(`registry stats warm-up failed: ${err.message}`));
  })
  .catch((err) => {
    log(`giving up on neo4j: ${err.message}`);
    process.exit(1);
  });

const shutdown = async (signal) => {
  log(`received ${signal}, shutting down`);
  server.close();
  await driver.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

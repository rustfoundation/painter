// Every crate name, held in memory. Name search is case-insensitive and partial, which no Neo4j index
// serves: each keystroke scanned all 421k Crate nodes (7 s on a cold cache). Reading the names once is an
// index-only scan (~2 s), refreshed in the background, so a search never touches the database.
import { hasWildcard, nameTester } from './match.mjs';

const REFRESH_MS = 15 * 60_000;

export class CrateNames {
  constructor() {
    this.names = null;
    this.lower = null;
    this.loadedAt = 0;
    this.loading = null;
  }

  set(names) {
    this.names = names;
    this.lower = names.map((n) => n.toLowerCase());
    this.byLower = new Map(this.lower.map((l, i) => [l, i]));
    this.loadedAt = Date.now();
  }

  get ready() {
    return this.names !== null;
  }

  /** Loads the names, or reloads them in the background once they are older than REFRESH_MS. */
  refresh(read) {
    if (this.loading || (this.ready && Date.now() - this.loadedAt < REFRESH_MS)) return this.loading ?? Promise.resolve();
    this.loading = read('MATCH (c:Crate) WHERE c.name IS NOT NULL RETURN collect(c.name) AS names')
      .then((rows) => this.set(rows[0]?.names ?? []))
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  /** The stored spelling of a name typed in any case. */
  fold(name) {
    const i = this.byLower?.get(String(name).toLowerCase());
    return i === undefined ? null : this.names[i];
  }

  /** Names matching a `*` / `?` pattern, at most `max`. */
  match(pattern, max) {
    const test = nameTester(pattern);
    const out = [];
    for (const n of this.names) {
      if (!test(n)) continue;
      out.push(n);
      if (out.length >= max) break;
    }
    return out;
  }

  /** Partial matches: the exact name, then prefixes, then the shortest names. */
  suggest(q, limit) {
    if (hasWildcard(q)) return this.match(q, limit);
    const needle = q.toLowerCase();
    const hits = [];
    for (let i = 0; i < this.lower.length; i += 1) {
      const at = this.lower[i].indexOf(needle);
      if (at >= 0) hits.push({ name: this.names[i], rank: this.lower[i] === needle ? 0 : at === 0 ? 1 : 2 });
    }
    hits.sort((a, b) => a.rank - b.rank || a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
    return hits.slice(0, limit).map((h) => h.name);
  }
}

export const crateNames = new CrateNames();

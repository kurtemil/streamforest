#!/usr/bin/env node
/**
 * Frågeplanerna: fäller en SQL-fråga som läser om en hel tabell för varje rad i en annan.
 *
 * **Varför.** 2026-11-02 läste Lagoms "Aldrig loggade" hela matloggen en gång per recept — 288 000
 * rader per sidvisning — och tog kontots gemensamma D1-kvot till 98 % på en förmiddag. Felet syns
 * inte i ett test med tio rader, för kostnaden växer som produkten av två tabeller. Det syns
 * däremot i SQLites frågeplan oavsett hur mycket data som finns, och det är den som läses här.
 *
 * **Hur.** Schemat byggs ur `migrations/` (eller ur `CREATE TABLE` i koden, för en app utan
 * migrationer), varje SQL-sträng i serverkoden körs genom `EXPLAIN QUERY PLAN`, och två mönster
 * fäller:
 *  - SCAN av en tabell under en korrelerad delfråga (`NOT EXISTS`, `IN` eller en skalär delfråga
 *    som körs om per rad, utan index att slå upp i).
 *  - SCAN av en tabell som inre slinga i en join, när den yttre slingan kan ge mer än en rad. En
 *    yttre uppslagning på en unik nyckel ger en rad, och då är det en genomläsning och inte en per
 *    rad — så ser en `DELETE … WHERE id = ?` ut när en främmande nyckel saknar index.
 * En sträng som inte går att förklara (dynamiskt hopsatt SQL) räknas upp men fäller inte.
 *
 * **Var.** Originalet ligger i `krutofv/scripts/`; varje app med D1 under krutofv.se har en kopia
 * som körs i dess CI. Ändras reglerna: ändra här och kopiera ut. `node sql-plan.mjs <repo>` kör
 * mot ett annat repo än det aktuella.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const verbose = process.argv.includes('-v');

const SKIP_DIRS = new Set([
  'node_modules',
  '.svelte-kit',
  'dist',
  'build',
  '.wrangler',
  'test-results'
]);
const SOURCE_DIRS = ['src', 'functions', 'workers', 'worker'];
const SQL_START = /^\s*(?:--[^\n]*\n\s*)*(SELECT|WITH|UPDATE|DELETE|INSERT|REPLACE)\b/i;
const NOT_ALIAS = new Set(
  'WHERE ON USING JOIN LEFT RIGHT INNER OUTER CROSS NATURAL FULL GROUP ORDER LIMIT HAVING SET VALUES UNION EXCEPT INTERSECT WINDOW RETURNING AS INDEXED NOT'.split(
    ' '
  )
);

function sourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|js|mjs)$/.test(name) && !/\.(test|spec)\.|\.d\.ts$/.test(name)) out.push(path);
  }
  return out;
}

/** Strängkonstanter i filen, så att `${KOLUMNER}` i en fråga kan ersättas med sin text. */
function constants(src) {
  const out = new Map();
  for (const m of src.matchAll(
    /const\s+([\p{L}_][\p{L}\p{N}_]*)\s*=\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*')/gu
  )) {
    out.set(m[1], m[2].slice(1, -1));
  }
  return out;
}

function inline(sql, consts) {
  for (let i = 0; i < 4 && /\$\{\s*[\p{L}_][\p{L}\p{N}_]*\s*\}/u.test(sql); i++) {
    sql = sql.replace(
      /\$\{\s*([\p{L}_][\p{L}\p{N}_]*)\s*\}/gu,
      (all, name) => consts.get(name) ?? all
    );
  }
  return sql;
}

function extract(file) {
  const src = readFileSync(file, 'utf8');
  const consts = constants(src);
  const lineOf = (i) => src.slice(0, i).split('\n').length;
  const found = [];
  for (const m of src.matchAll(/`((?:[^`\\]|\\.)*)`/gs)) {
    const sql = inline(m[1], consts);
    if (SQL_START.test(sql)) found.push({ sql, line: lineOf(m.index) });
  }
  for (const m of src.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) {
    if (SQL_START.test(m[1]) && m[1].length > 15) found.push({ sql: m[1], line: lineOf(m.index) });
  }
  return found;
}

function buildSchema(db) {
  const dir = join(root, 'migrations');
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      try {
        db.exec(readFileSync(join(dir, f), 'utf8'));
      } catch (e) {
        console.log(`  ! migrations/${f} gick inte att köra lokalt: ${e.message}`);
      }
    }
    return;
  }
  // Ingen migrationskatalog: tabellerna skapas i koden med CREATE TABLE IF NOT EXISTS.
  const ddl = SOURCE_DIRS.flatMap((d) => sourceFiles(join(root, d))).flatMap((f) =>
    [
      ...readFileSync(f, 'utf8').matchAll(
        /`([^`]*\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b[^`]*)`/gi
      )
    ].map((m) => m[1].replace(/\$\{[^}]*\}/g, ''))
  );
  for (const kind of [/CREATE\s+TABLE/i, /CREATE\s+(UNIQUE\s+)?INDEX/i]) {
    for (const s of ddl.filter((s) => kind.test(s))) {
      try {
        db.exec(s);
      } catch {
        // En tabell som redan finns, eller ett index på en kolumn som läggs till senare.
      }
    }
  }
}

function explain(db, sql) {
  let error;
  for (const fill of ['', '?', '1']) {
    try {
      return { plan: db.prepare(`EXPLAIN QUERY PLAN ${sql.replace(/\$\{[^}]*\}/g, fill)}`).all() };
    } catch (e) {
      error = e.message;
    }
  }
  return { error };
}

function check(db, tables, sql) {
  const { plan, error } = explain(db, sql);
  if (!plan) return { error };

  // Alias → tabell, ur frågans egen text: planen säger "SCAN e", inte "SCAN food_log_entries".
  const aliases = new Map();
  for (const m of sql.matchAll(
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+([A-Za-z_]\w*)(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi
  )) {
    aliases.set(m[1], m[1]);
    if (m[2] && !NOT_ALIAS.has(m[2].toUpperCase())) aliases.set(m[2], m[1]);
  }
  // CTE:er som bara är en VALUES-lista har ett fast antal rader och är ingen växande yttre slinga.
  const constant = new Set(
    [...sql.matchAll(/\b([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s+AS\s*\(\s*VALUES\b/gi)].map((m) => m[1])
  );
  const writes = /^\s*(?:--[^\n]*\n\s*)*(DELETE|UPDATE)\b/i.test(sql);
  const tableOf = (detail) => aliases.get(detail.split(' ')[1]) ?? detail.split(' ')[1];
  const isLoop = (p) => /^(SCAN|SEARCH) /.test(p.detail) && !/^SCAN CONSTANT ROW/.test(p.detail);
  const isTableScan = (p) => /^SCAN /.test(p.detail) && tables.has(tableOf(p.detail));

  const singleRow = (p) => {
    if (/USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(p.detail)) return true;
    const m = p.detail.match(/USING (?:COVERING )?(?:INDEX (\S+)|PRIMARY KEY) \(([^)]*)\)/);
    if (!m) return false;
    const eq = m[2].split(' AND ').filter((t) => /^[\w.]+=\?$/.test(t)).length;
    const table = tableOf(p.detail);
    if (!m[1])
      return (
        eq ===
        db
          .prepare(`PRAGMA table_info("${table}")`)
          .all()
          .filter((c) => c.pk > 0).length
      );
    const index = db
      .prepare(`PRAGMA index_list("${table}")`)
      .all()
      .find((i) => i.name === m[1]);
    return !!index?.unique && eq === db.prepare(`PRAGMA index_info("${m[1]}")`).all().length;
  };

  const byId = new Map(plan.map((p) => [p.id, p]));
  const underCorrelated = (p) => {
    for (let q = byId.get(p.parent); q; q = byId.get(q.parent))
      if (q.detail.startsWith('CORRELATED')) return true;
    return false;
  };

  const problems = [];
  for (const p of plan.filter(isTableScan)) {
    if (underCorrelated(p)) {
      problems.push(`${p.detail} — korrelerad delfråga, hela tabellen läses en gång per rad`);
      continue;
    }
    const loops = plan.filter((s) => s.parent === p.parent && isLoop(s));
    // I en DELETE eller UPDATE står kontrollerna av främmande nycklar som syskon i planen, men de
    // körs en gång per rad i måltabellen — det är bara den som är yttre slinga.
    const before = writes && p.parent === 0 ? loops.slice(0, 1) : loops.slice(0, loops.indexOf(p));
    const outer = before.filter((s) => s !== p && !constant.has(tableOf(s.detail)));
    const many = outer.find((s) => !singleRow(s));
    if (many)
      problems.push(
        `${p.detail} — inre slinga, hela tabellen läses en gång per rad i "${many.detail}"`
      );
  }
  return { problems };
}

const db = new DatabaseSync(':memory:');
buildSchema(db);
const tables = new Set(
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name)
);

const queries = new Map();
for (const file of SOURCE_DIRS.flatMap((d) => sourceFiles(join(root, d)))) {
  for (const { sql, line } of extract(file)) {
    const key = sql
      .replace(/--[^\n]*/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const where = `${relative(root, file)}:${line}`;
    if (queries.has(key)) queries.get(key).where.push(where);
    else queries.set(key, { sql, where: [where] });
  }
}

let failed = 0;
const unexplained = [];
for (const { sql, where } of queries.values()) {
  const { problems, error } = check(db, tables, sql);
  if (error) unexplained.push(`${where.join(', ')} (${error})`);
  else if (problems.length) {
    failed++;
    console.log(`✗ ${where.join(', ')}\n    ${problems.join('\n    ')}`);
  }
}

console.log(
  `${relative(process.cwd(), root) || '.'}: ${queries.size} frågor mot ${tables.size} tabeller, ` +
    `${failed} läser om en tabell per rad, ${unexplained.length} gick inte att förklara`
);
if (verbose) for (const u of unexplained) console.log(`  ? ${u}`);
if (failed) {
  console.log(
    'Lägg ett index på kolumnen som slås upp, eller skriv om frågan. Se kommentaren överst i skriptet.'
  );
  process.exit(1);
}

#!/usr/bin/env node
/*
 * Studio harvest detector: finds possibly reusable work in a range of commits.
 * Deterministic and incremental: reads `git log --numstat` for the range only,
 * never executes project code, never calls AI, and needs no credentials.
 *
 *   node harvest-detect.mjs --repo-name owner/name --range <before>..<after> --out report.json [--summary summary.md]
 *   node harvest-detect.mjs --repo-name owner/name --state .studio/harvest-state.json --out report.json
 *
 * Options: --cwd <dir> (repository, default .)  --branch <name>  --registry <registry.json> (compare locally)
 * Exit: 0 report written (including "skipped" reports); 1 failure, state unchanged.
 * State (local mode) advances only after a complete, non-degraded report is written.
 * Disable: STUDIO_HARVEST=off, or "enabled": false in .studio/harvest.json.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const VERSION = 1;
const RESTRICTED_REPOS = ['mycareassist2.0', 'actone', 'hoboken-family-dental'];
const CLIENT_REPOS = ['places-pilates-skylar', 'garden-street-wix-redesign'];
const SHARED_BPL = /^bpl-/i;
const DENY = [/(^|\/)\.env/, /\.(pem|key|p12|keystore)$/, /(^|\/)secrets?\//, /(^|\/)client-imports\//, /(^|\/)(node_modules|dist|build|coverage|\.studio|vendor)\//, /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/];
const ASSET = /\.(png|jpe?g|webp|avif|gif|ico|mp4|mov|webm|mp3|wav|woff2?|ttf|otf|pdf|psd|ai|fig|sketch|zip)$/i;
const TEST = /\.(test|spec|stories)\.[jt]sx?$/;
const CSS_SIGNALS = /@keyframes|animation-timeline|view-timeline|scroll-timeline|@property|@container|clip-path|mask-image|view-transition|scroll-snap|@layer|mix-blend-mode|backdrop-filter|clamp\(/;
const SVG_SIGNALS = /<animate|<filter|<pattern|<mask|<clipPath|<linearGradient/;
const INTEGRATION_DEPS = /^(stripe|@stripe\/|firebase|firebase-admin|@clerk\/|@supabase\/|qrcode|qr-code|three|@react-three\/|gsap|lenis|@studio-freight\/lenis|remotion|@remotion\/|resend|@sendgrid\/|hono|leaflet|react-leaflet|sharp|mapbox-gl|@googlemaps\/|twilio|square|@square\/|acuity|calendly|@tanstack\/react-query|zod)/;
const MIN_NEW = 20;
const MIN_MODIFIED = 40;
const MIN_DOC = 30;
const RECURSION_AUTHOR = /studio-harvest|github-actions\[bot\]/i;
const RECURSION_SUBJECT = /\[skip harvest\]|^harvest:/i;

const slugify = (s) => s.replace(/\.[^.]+$/, '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
const tokens = (s) => new Set(slugify(s).split('-').filter((t) => t.length > 2 && !['src', 'index', 'component', 'components', 'section', 'the', 'and'].includes(t)));

export function ownershipFor(repoName, config) {
  const name = repoName.split('/').pop().toLowerCase();
  if (RESTRICTED_REPOS.includes(name)) return { ownership: 'studio', reuse: 'restricted', reason: 'restricted repository: lessons only, never code' };
  if (SHARED_BPL.test(name)) return { ownership: 'shared-bpl', reuse: 'ask', reason: 'BPL is co-owned with Anne; permission required' };
  if (CLIENT_REPOS.includes(name)) return { ownership: 'client', reuse: 'ask', reason: 'client project; ownership not assumed' };
  if (config?.ownership === 'studio' && config?.reuse === 'allowed') return { ownership: 'studio', reuse: 'allowed', reason: 'declared studio-owned in .studio/harvest.json' };
  const ownership = config?.ownership ?? 'unknown';
  return { ownership, reuse: config?.reuse === 'restricted' ? 'restricted' : 'ask', reason: ownership === 'unknown' ? 'ownership not declared; approval required' : `declared ${ownership}` };
}

/** Maps one changed file to a candidate unit, or null when it is not a candidate on its own. */
export function classify(path, added, status, addedText) {
  let m;
  if ((m = /(^|\/)(features|modules)\/([^/]+)\//.exec(path))) return { unit: `feature-${m[3]}`, kind: 'feature', label: 'studio:capability' };
  if ((m = /^(worker|workers|functions|server|api)\//.exec(path)) && /\.(m?[jt]s|tsx?)$/.test(path) && !TEST.test(path)) return { unit: `integration-${m[1]}`, kind: 'integration', label: 'studio:capability' };
  if (TEST.test(path)) return null;
  if (/^(scripts|bin|tools)\/[^/]+\.(m?[jt]s|sh|py)$/.test(path)) return { unit: slugify(basename(path)), kind: 'script', label: 'studio:capability' };
  if (/\.(glsl|frag|vert|wgsl)$/.test(path)) return { unit: slugify(basename(path)), kind: 'immersive', label: 'studio:creative' };
  if (/(^|\/)(emails?|newsletters?)\/.+\.(html|mjml|[jt]sx)$/.test(path)) return { unit: slugify(basename(path)), kind: 'marketing', label: 'studio:creative' };
  if (/\/use[A-Z]\w*\.[jt]sx?$/.test(path)) return { unit: slugify(basename(path)), kind: 'pattern', label: 'studio:capability' };
  if (/^src\/.+\.(tsx|jsx|vue|svelte)$/.test(path)) return { unit: slugify(basename(path)), kind: 'component', label: 'studio:capability' };
  if (/^src\/(lib|utils|helpers)\/[^/]+\.(m?[jt]s)$/.test(path)) return { unit: slugify(basename(path)), kind: 'pattern', label: 'studio:capability' };
  if (/\.(css|scss)$/.test(path) && (added >= MIN_MODIFIED || CSS_SIGNALS.test(addedText))) return { unit: slugify(basename(path)), kind: 'creative', label: 'studio:creative', signals: CSS_SIGNALS.test(addedText) ? ['css technique'] : ['large stylesheet change'] };
  if (/\.svg$/.test(path) && status === 'A' && added >= 60 && SVG_SIGNALS.test(addedText)) return { unit: slugify(basename(path)), kind: 'creative', label: 'studio:creative', signals: ['svg technique (check it is not client branding)'] };
  if (/\.md$/.test(path) && !/(^|\/)(README|CHANGELOG|LICENSE|CODE_OF_CONDUCT)\.md$/i.test(path) && added >= MIN_DOC) return { unit: slugify(basename(path)), kind: 'knowledge', label: 'studio:improvement' };
  return null;
}

export function compareToRegistry(candidate, repoName, registry) {
  if (!registry) return { verdict: 'unknown', match: null };
  for (const r of registry.records) {
    const sources = [`${r.source.repo}/${r.source.path}`, ...(r.also_in ?? [])];
    if (candidate.files.some((f) => sources.some((s) => `${repoName}/${f}`.startsWith(s.replace(/\/$/, ''))))) return { verdict: 'registered', match: r.id };
  }
  const mine = tokens(candidate.unit);
  let best = null;
  for (const r of registry.records) {
    const theirs = new Set([...tokens(r.id), ...(r.keywords ?? []).flatMap((k) => [...tokens(k)])]);
    const overlap = [...mine].filter((t) => theirs.has(t)).length;
    const score = mine.size ? overlap / mine.size : 0;
    if (overlap >= 1 && score >= 0.5 && (!best || score > best.score)) best = { id: r.id, score };
  }
  return best ? { verdict: 'possible-duplicate', match: best.id } : { verdict: 'new', match: null };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function detect({ cwd = '.', repoName, range, branch, registry, config, env = process.env }) {
  const base = { version: VERSION, repo: repoName, range, branch: branch ?? null, generatedAt: new Date().toISOString(), candidates: [], skippedFiles: { assets: 0, denied: 0, trivial: 0 }, commits: { included: 0, excluded: 0 } };
  if (env.STUDIO_HARVEST === 'off' || config?.enabled === false) return { ...base, skipped: 'disabled' };
  if (branch && /^harvest\//.test(branch)) return { ...base, skipped: 'harvest branch (loop prevention)' };
  const owner = ownershipFor(repoName, config);
  if (owner.reuse === 'restricted') return { ...base, skipped: owner.reason, ownership: owner };
  const restrictedPaths = (config?.restrictedPaths ?? []).map((p) => p.replace(/\/$/, ''));

  const log = git(cwd, ['log', '--no-merges', '--numstat', '--format=%x1e%H%x1f%an%x1f%s', range]);
  const files = new Map();
  for (const chunk of log.split('\x1e').filter((c) => c.trim())) {
    const [header, ...lines] = chunk.trim().split('\n');
    const [sha, author, subject] = header.split('\x1f');
    if (RECURSION_AUTHOR.test(author) || RECURSION_SUBJECT.test(subject)) {
      base.commits.excluded++;
      continue;
    }
    base.commits.included++;
    for (const line of lines.filter(Boolean)) {
      const [a, , ...rest] = line.split('\t');
      const path = rest.join('\t').replace(/.*=> /, '').replace(/[{}]/g, '');
      const entry = files.get(path) ?? { added: 0, shas: new Set() };
      entry.added += a === '-' ? 0 : Number(a);
      entry.shas.add(sha);
      files.set(path, entry);
    }
  }
  const [from, to] = range.split('..').map((ref) => git(cwd, ['rev-parse', ref]).trim());
  base.range = `${from}..${to}`;
  const statusOf = new Map(git(cwd, ['diff', '--name-status', '--no-renames', from, to]).split('\n').filter(Boolean).map((l) => [l.split('\t').pop(), l[0]]));

  const units = new Map();
  for (const [path, { added, shas }] of files) {
    const status = statusOf.get(path);
    if (!status || status === 'D') continue;
    if (DENY.some((re) => re.test(path)) || restrictedPaths.some((p) => path === p || path.startsWith(`${p}/`))) { base.skippedFiles.denied++; continue; }
    if (ASSET.test(path)) { base.skippedFiles.assets++; continue; }
    if (basename(path) === 'package.json' && status !== 'D') {
      const diff = git(cwd, ['diff', from, to, '--', path]);
      for (const [, dep] of diff.matchAll(/^\+\s+"([^"]+)":\s*"[^"]+"/gm)) {
        if (INTEGRATION_DEPS.test(dep)) {
          const unit = `dependency-${slugify(dep)}`;
          units.set(unit, { unit, kind: 'integration', label: 'studio:capability', files: [path], added: 0, change: 'new', signals: [`new dependency ${dep}`], shas: [...shas] });
        }
      }
      continue;
    }
    const addedText = /\.(css|scss|svg)$/.test(path) ? git(cwd, ['diff', from, to, '--', path]).split('\n').filter((l) => l.startsWith('+')).join('\n') : '';
    const c = classify(path, added, status, addedText);
    if (!c) { base.skippedFiles.trivial++; continue; }
    const u = units.get(c.unit) ?? { unit: c.unit, kind: c.kind, label: c.label, files: [], added: 0, change: 'modified', signals: [], shas: [] };
    u.files.push(path);
    u.added += added;
    if (status === 'A') u.change = 'new';
    for (const s of c.signals ?? []) if (!u.signals.includes(s)) u.signals.push(s);
    for (const s of shas) if (!u.shas.includes(s)) u.shas.push(s);
    units.set(c.unit, u);
  }

  for (const u of units.values()) {
    const big = u.change === 'new' ? u.added >= MIN_NEW : u.added >= MIN_MODIFIED;
    if (!big && u.signals.length === 0) { base.skippedFiles.trivial += u.files.length; continue; }
    const kind = u.kind;
    const candidate = { key: `${kind}/${repoName}/${u.unit}`, ...u, ownership: owner.ownership, reuse: owner.reuse, ownershipReason: owner.reason, head: to };
    candidate.comparison = compareToRegistry(candidate, repoName, registry);
    if (candidate.comparison.verdict === 'registered') candidate.change = 'improvement';
    base.candidates.push(candidate);
  }
  base.candidates.sort((a, b) => a.key.localeCompare(b.key));
  return { ...base, ownership: owner, registry: registry ? 'compared' : 'not compared' };
}

export function toMarkdown(report) {
  const lines = [`## Studio harvest: ${report.repo}`, '', `Range \`${report.range}\`${report.branch ? ` on \`${report.branch}\`` : ''}.`];
  if (report.skipped) return [...lines, '', `Skipped: ${report.skipped}.`].join('\n') + '\n';
  lines.push(`Ownership: ${report.ownership.ownership}, reuse ${report.ownership.reuse} (${report.ownership.reason}). Registry: ${report.registry}${report.degraded ? ' (unavailable; state not advanced)' : ''}.`, '');
  if (!report.candidates.length) lines.push('No candidates. Routine changes only.');
  else {
    lines.push('| Key | Label | Change | Lines added | Registry | Files |', '|---|---|---|---|---|---|');
    for (const c of report.candidates) lines.push(`| \`${c.key}\` | ${c.label} | ${c.change} | ${c.added} | ${c.comparison.verdict}${c.comparison.match ? ` (${c.comparison.match})` : ''} | ${c.files.map((f) => `\`${f}\``).join(', ')}${c.signals.length ? ` (${c.signals.join('; ')})` : ''} |`);
  }
  lines.push('', `Commits: ${report.commits.included} included, ${report.commits.excluded} excluded (harvest or bot). Files skipped: ${report.skippedFiles.assets} assets, ${report.skippedFiles.denied} restricted, ${report.skippedFiles.trivial} routine.`);
  return lines.join('\n') + '\n';
}

function writeAtomic(file, content) {
  const tmp = join(dirname(file), `.${basename(file)}.tmp`);
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

function main() {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) opts[args[i].replace(/^--/, '')] = args[i + 1]?.startsWith('--') || args[i + 1] === undefined ? true : args[++i];
  const cwd = opts.cwd ?? '.';
  if (!opts['repo-name'] || !opts.out || (!opts.range && !opts.state)) {
    console.error('Usage: harvest-detect.mjs --repo-name owner/name (--range a..b | --state file) --out report.json [--summary file] [--registry file] [--branch name] [--cwd dir]');
    process.exit(1);
  }
  const configPath = join(cwd, '.studio/harvest.json');
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : null;
  let range = opts.range;
  let state = null;
  if (!range) {
    state = existsSync(opts.state) ? JSON.parse(readFileSync(opts.state, 'utf8')) : null;
    const head = git(cwd, ['rev-parse', 'HEAD']).trim();
    if (!state) {
      writeAtomic(opts.state, JSON.stringify({ version: VERSION, repo: opts['repo-name'], lastSha: head, lastRun: new Date().toISOString() }, null, 2) + '\n');
      const report = { version: VERSION, repo: opts['repo-name'], range: `${head}..${head}`, skipped: 'baseline recorded; the next run scans changes after this commit', candidates: [] };
      writeAtomic(opts.out, JSON.stringify(report, null, 2) + '\n');
      console.log(toMarkdown(report));
      return;
    }
    range = `${state.lastSha}..${head}`;
  }
  let registry = null;
  let degraded = false;
  if (opts.registry) {
    try {
      registry = JSON.parse(readFileSync(opts.registry, 'utf8'));
    } catch (error) {
      degraded = true;
      console.error(`Registry unavailable (${error.message.split('\n')[0]}); reporting without comparison.`);
    }
  }
  const report = { ...detect({ cwd, repoName: opts['repo-name'], range, branch: opts.branch === true ? undefined : opts.branch, registry, config }), ...(degraded && { degraded: true }) };
  writeAtomic(opts.out, JSON.stringify(report, null, 2) + '\n');
  const md = toMarkdown(report);
  if (opts.summary) writeFileSync(opts.summary, md, { flag: 'a' });
  console.log(md);
  if (state && !degraded && report.skipped !== 'disabled') {
    writeAtomic(opts.state, JSON.stringify({ ...state, lastSha: range.split('..')[1], lastRun: new Date().toISOString() }, null, 2) + '\n');
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    main();
  } catch (error) {
    console.error(`Harvest detection failed; state not advanced. ${error.message}`);
    process.exit(1);
  }
}

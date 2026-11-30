#!/usr/bin/env node
/* ==========================================================================
   check-shared-reuse.mjs — surfaces inherit, never fork (zero dependencies).

   LAW: the cross-surface shell lives in exactly two shared files —
   design-system/shell.css (sticky/tabbar geometry) and
   design-system/components.css (pill grammar). A per-page copy forces N
   edits and leaves some surfaces (e.g. the engine fork) unfixable.

   Four hard-fail detectors (exit 1 on any hit outside the owner):

     D1 STICKY  `position:sticky` outside shell.css.
     D2 STUCK   an `is-stuck` scroll listener outside shell.js/components.js
                (inline <script> blocks count; pure CSS selectors do not).
     D3 TABBAR  a `margin*:` declaration on a `*tabbar*` selector outside
                shell.css (covers .ds-tabbar and its page aliases
                .w-tabbar/.g-tabbar/.eng-tabbar + tabbar children like #steps).
     D4 PILL    a `.pill`/`.dpill`/`.tchip` selector outside components.css
                (`.pills` containers and `radius.pill` tokens do not match).

   Baselines measured 2026-11-30 (all four detectors red):
     D1 sticky=8 in 5 files (pitch.html 3, index.html 1, engine.html 1,
        components.css 2, gallery-pitch.css 1; shell.css witness=1).
     D2 stuck=3 files (pitch.html, index.html, design-system/index.html).
     D3 tabbar-margins=2 rules in 2 files (index.html, design-system/index.html).
     D4 pill=11 matches in 2 files (pitch.html 9, engine.html 2).
   Cutover 2026-11-30: all forks adopted into the shared layer, so the new
   baseline is ZERO outside hits on every detector. Each detector still
   asserts a NONZERO witness (the shared owner still carries the pattern):
   a witness that matches no file passes vacuously, so a missing witness
   exits 2 (VACUOUS) — fix the regex/owner before trusting green. Fixing a
   fork means updating this gate's expected counts in the same change — never
   deleting the detector to reach green.

   Non-vacuity proof: copy this file to scratch, neuter one detector regex,
   run the copy, confirm a nonzero exit. Never mutate this file to test it.
   ========================================================================== */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const SHELL_CSS = 'design-system/shell.css';
const SHARED_JS = new Set(['design-system/components.js']);
const OWNER_CSS = 'design-system/components.css';

const HTML = ['index.html', 'pitch.html', 'engine.html', 'design-system/index.html'];
const CSS = [...readdirSync(path.join(ROOT, 'design-system'))
  .filter((f) => f.endsWith('.css')).map((f) => `design-system/${f}`), 'engine-pitch.css'];
const JS = ['design-system/components.js', 'design-system/gallery-specimens.js',
  'design-system/gallery-workbench.js'];

const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '');
const styleBlocks = (html) =>
  [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n');
const scriptBlocks = (html) =>
  [...html.matchAll(/<script(?![^>]*\bsrc\b)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const loc = (file, idx, text) => `${file}:${text.slice(0, idx).split('\n').length}`;

const fails = [];
const fail = (d, where, detail) => fails.push(`FAIL [${d}] ${where} — ${detail}`);
let vacuous = false;

/* ------------------------------------------------------------------ D1 -- */
{
  const witness = (strip(read(SHELL_CSS)).match(/position\s*:\s*sticky/gi) || []).length;
  const hits = [];
  for (const f of [...HTML, ...CSS.filter((c) => c !== SHELL_CSS)]) {
    let text = read(f);
    if (f.endsWith('.html')) text = styleBlocks(text);
    const clean = strip(text);
    for (const m of clean.matchAll(/position\s*:\s*sticky/gi)) hits.push(loc(f, m.index, clean));
    const n = (clean.match(/position\s*:\s*sticky/gi) || []).length;
    if (n) fail('D1', f, `${n} position:sticky outside ${SHELL_CSS}`);
  }
  console.log(`D1 sticky — shell.css witness=${witness}, outside=${hits.length} in ${new Set(hits.map((h) => h.split(':')[0])).size} files`);
  if (!witness) { console.log('VACUOUS [D1] shell.css has no position:sticky — regex or owner drifted'); vacuous = true; }
  if (!hits.length) console.log('PASS [D1] zero outside sticky — surfaces inherit shell.css');
}

/* ------------------------------------------------------------------ D2 -- */
{
  const hits = [];
  for (const f of HTML) {
    if (scriptBlocks(read(f)).some((s) => s.includes('is-stuck'))) {
      hits.push(f);
      fail('D2', f, `inline <script> toggles is-stuck — owner is ${[...SHARED_JS].join(' / ')}`);
    }
  }
  for (const f of JS) {
    if (SHARED_JS.has(f)) continue;
    if (read(f).includes('is-stuck')) { hits.push(f); fail('D2', f, 'is-stuck listener outside the shared layer'); }
  }
  const ownerHolds = [...SHARED_JS].some((f) => { try { return read(f).includes('is-stuck'); } catch { return false; } });
  console.log(`D2 stuck — listener forks=${hits.length} in ${hits.length ? hits.join(', ') : 'none'} (shared owner holds is-stuck: ${ownerHolds ? 'yes' : 'NO'})`);
  if (!ownerHolds) fail('D2', [...SHARED_JS].join(' / '), 'shared owner has no is-stuck — the stick cutover is missing');
  if (!hits.length && ownerHolds) console.log('PASS [D2] zero listener forks — stick lives in components.js');
}

/* ------------------------------------------------------------------ D3 -- */
{
  const hits = [];
  const scan = (f, css) => {
    for (const m of strip(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/tabbar/.test(m[1]) && /(^|;|\s)margin(-block|-inline)?\s*:/.test(m[2])) {
        hits.push(`${f}:${m[1].trim().slice(0, 60)}`);
        fail('D3', f, `tabbar margin "${m[1].trim().slice(0, 60)}" outside ${SHELL_CSS}`);
      }
    }
  };
  for (const f of HTML) scan(f, styleBlocks(read(f)));
  for (const f of CSS) { if (f !== SHELL_CSS) scan(f, read(f)); }
  const shellRules = (strip(read(SHELL_CSS)).match(/tabbar/g) || []).length;
  console.log(`D3 tabbar-margins — shell.css tabbar refs=${shellRules}, outside=${hits.length} (${hits.join(' | ') || 'none'})`);
  if (!shellRules) { console.log('VACUOUS [D3] shell.css mentions no tabbar — owner drifted'); vacuous = true; }
  if (!hits.length) console.log('PASS [D3] zero outside tabbar margins — surfaces inherit shell.css');
}

/* ------------------------------------------------------------------ D4 -- */
{
  const RE = /(?<![\w-])\.(pill|dpill|tchip)(?![\w-])/g;
  const hits = [];
  const scan = (f, css) => {
    const n = (strip(css).match(RE) || []).length;
    if (n) { hits.push(`${f} x${n}`); fail('D4', f, `${n} .pill/.dpill/.tchip selector(s) outside ${OWNER_CSS}`); }
  };
  for (const f of HTML) scan(f, styleBlocks(read(f)));
  for (const f of CSS) { if (f !== OWNER_CSS) scan(f, read(f)); }
  const ownerRefs = (strip(read(OWNER_CSS)).match(/data-variant="pill"|\.ds-tab\b/g) || []).length;
  console.log(`D4 pill — components.css pill-grammar refs=${ownerRefs}, outside=${hits.join(', ') || 'none'}`);
  if (!ownerRefs) { console.log('VACUOUS [D4] components.css owns no pill grammar — owner drifted'); vacuous = true; }
  if (!hits.length) console.log('PASS [D4] zero outside pill forks — surfaces inherit components.css');
}

if (vacuous) { console.log('RESULT: VACUOUS — a detector matched nothing, fix the regex before trusting green'); process.exit(2); }
if (fails.length) {
  console.log(fails.join('\n'));
  console.log(`RESULT: FAIL — ${fails.length} shared-reuse violation(s), surfaces must inherit shell.css/components.css`);
  process.exit(1);
}
if (!fails.length) console.log('RESULT: PASS — no shared-reuse forks');

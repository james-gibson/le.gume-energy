#!/usr/bin/env node
/**
 * The publish guard.
 *
 * A public documentation site is a small, permanent promise. This file is the
 * only thing standing between a careless build and that promise, so every check
 * below names the failure it prevents and fails with a message a human can act
 * on.
 *
 * Run after `vite build` (it is part of `npm run build`), or standalone with
 * `npm run guard` against an existing dist/.
 *
 * Exit 1 on the first class of failure that is not merely advisory.
 */
import { readFileSync } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { readState } from './rotation-state.mjs'

const DIST = 'dist'
const failures = []
const notes = []

function fail(check, detail) {
  failures.push({ check, detail })
}

async function readText(path) {
  return readFile(path, 'utf8')
}

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else out.push(full)
  }
  return out
}

// --- 1. the output exists and is the shape Pages expects -------------------
let files
try {
  files = await walk(DIST)
} catch {
  console.error('guard: dist/ is missing — run `npm run build` first')
  process.exit(1)
}

const rel = files.map((f) => relative(DIST, f))
for (const required of ['index.html', '404.html', '.nojekyll', 'favicon.svg', 'robots.txt', 'llms.txt']) {
  if (!rel.includes(required)) {
    fail('required-file', `${required} is missing from dist/ (see scripts/postbuild.mjs)`)
  }
}

const indexHtml = await readText(join(DIST, 'index.html')).catch(() => '')
const notFoundHtml = await readText(join(DIST, '404.html')).catch(() => '')

// Every shell carries its own prerendered markup now, so identical files are no
// longer the invariant. The invariant is that every shell boots the same
// application: a deep link must start the app, not serve a stale page.
const appScript = /<script[^>]+src="[^"]*assets\/index-[^"]+\.js"/.exec(indexHtml)?.[0]
if (!appScript) {
  fail('spa-fallback', 'dist/index.html does not load the application bundle')
} else if (notFoundHtml && !notFoundHtml.includes(appScript)) {
  fail('spa-fallback', 'dist/404.html does not load the application bundle')
}

// --- 2. the base path agrees with the deployed location -------------------
// package.json `homepage` is the single declaration of where this site lives.
const pkg = JSON.parse(await readText('package.json'))
const expectedBase = pkg.homepage ? new URL(pkg.homepage).pathname : '/'
if (!indexHtml.includes(`${expectedBase}assets/`)) {
  fail(
    'base-path',
    `index.html does not load assets from ${expectedBase}assets/ — check vite.config.ts base ` +
      `against package.json homepage`,
  )
}

// The mount itself ("/le.gume") is legitimate — it is the home link. Anything
// else must sit under it.
const mount = expectedBase.replace(/\/$/, '')
const rootRefs = [...indexHtml.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1])
for (const ref of rootRefs) {
  if (ref !== mount && !ref.startsWith(expectedBase)) {
    fail('base-path', `index.html references ${ref}, which escapes the mount ${expectedBase}`)
  }
}

// --- 3. nothing shipped points back at source or at a map -----------------
for (const file of rel) {
  if (file.endsWith('.map')) fail('sourcemap', `${file} is a source map; set sourcemap: false`)
}
const scripts = files.filter((f) => f.endsWith('.js'))
const jsText = (await Promise.all(scripts.map((f) => readText(f)))).join('\n')

if (/\/src\/[A-Za-z0-9_-]+\.(?:tsx?|css)/.test(indexHtml) || /from\s*"\/src\//.test(jsText)) {
  fail('dev-paths', 'output refers to /src/ — a dev server URL leaked into the bundle')
}

// --- 4. placeholders in shipped markup ------------------------------------
// Scope: the HTML shells. Prose lives in the JS bundle, where these words can be
// legitimate documentation, so scanning it would flag this very file's subject.
const placeholder = /\b(?:TODO|FIXME|lorem ipsum)\b|example\.com/i
for (const [name, html] of [
  ['index.html', indexHtml],
  ['404.html', notFoundHtml],
]) {
  if (placeholder.test(html)) fail('placeholder', `${name} still contains a placeholder`)
}

// --- 5. nothing private or secret-looking anywhere ------------------------
const leakPatterns = [
  [/\/Users\/[A-Za-z0-9._-]+/, 'an absolute macOS home path'],
  [/\/home\/[A-Za-z0-9._-]+/, 'an absolute Linux home path'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key id'],
  [/\bsk-(?:live|proj|ant)-[A-Za-z0-9_-]{16,}/, 'an API secret'],
  [/\b(?:password|passwd|secret|token)\s*[:=]\s*["'][^"']{8,}["']/i, 'a hardcoded credential'],
  [/127\.0\.0\.1:\d+/, 'a loopback URL'],
  [/localhost:\d+/, 'a localhost URL'],
]
for (const [pattern, what] of leakPatterns) {
  const hit = jsText.match(pattern) ?? indexHtml.match(pattern)
  if (hit) fail('leak', `output contains ${what}: ${hit[0].slice(0, 60)}`)
}

// --- 6. every real route has its own shell, and the content is in the bundle -
const contentFiles = (await walk('src/content')).filter((f) => f.endsWith('.md'))
if (contentFiles.length === 0) fail('content', 'src/content/**/*.md matched nothing')

const sections = [...new Set(contentFiles.map((f) => relative('src/content', f).split('/')[0]))]
const routes = [...sections, ...contentFiles.map((f) => relative('src/content', f).replace(/\.md$/, ''))]

for (const route of routes) {
  try {
    await access(join(DIST, route, 'index.html'))
  } catch (error) {
    // Only a missing file is the finding; anything else is this script being wrong.
    if (!error || error.code !== 'ENOENT') throw error
    fail(
      'route-shell',
      `dist/${route}/index.html is missing — GitHub Pages would answer 404 for /${route}`,
    )
  }
}

for (const file of contentFiles) {
  const route = relative('src/content', file).replace(/\.md$/, '')
  const source = await readText(file)
  const title = /^title:\s*(.+)$/m.exec(source)?.[1]?.trim().replace(/^["']|["']$/g, '')
  if (!title) {
    fail('content', `${file} has no title: in frontmatter`)
    continue
  }
  // Every isotope page is a compound and must declare its slots, even if none.
  // `what-is-an-isotope.md` explains the format; it is not itself an isotope.
  const isFormatPage = route === 'isotopes/what-is-an-isotope'
  if (route.startsWith('isotopes/') && !isFormatPage && !/^slots:/m.test(source)) {
    fail(
      'isotope',
      `${file} is an isotope but has no \`slots:\` frontmatter (use \`slots: none\`)`,
    )
  }
  // Announcing the presumptions is what makes two isotopes comparable: an
  // attack surface is only assessable against a stated runtime and era.
  if (route.startsWith('isotopes/') && !isFormatPage && !/^presumes:/m.test(source)) {
    fail(
      'isotope',
      `${file} is an isotope but never announces \`presumes:\` (runtime, platform, permissions)`,
    )
  }
  // React escapes nothing in JS string literals, but the bundler may split
  // long strings; a title is short enough to appear whole.
  if (!jsText.includes(title)) {
    fail('content', `${file} ("${title}") is not present in the built bundle`)
  }
}

// --- 7. internal links point at routes that exist -------------------------
// Markdown authors write root-absolute links ("/docs/quickstart") because that
// is how the site reads in a browser. The mount prefix is applied at render
// time, so the check here is against routes, not against the built HTML.
const knownRoutes = new Set([
  '/',
  '/charts',
  '/universes',
  '/design',
  '/palette',
  ...sections.map((s) => `/${s}`),
  ...contentFiles.map((f) => `/${relative('src/content', f).replace(/\.md$/, '')}`),
])
const knownFiles = new Set(['/llms.txt', '/robots.txt', '/feed.xml', '/rules.md', '/favicon.svg', '/bare', '/nojs', '/deck.html'])
for (const file of contentFiles) {
  const source = await readText(file)
  for (const match of source.matchAll(/\]\((\/[^)\s]*)\)/g)) {
    const target = match[1].replace(/#.*$/, '').replace(/\/$/, '') || '/'
    if (knownRoutes.has(target) || knownFiles.has(target)) continue
    fail('link', `${file} links to ${match[1]}, which is not a route on this site`)
  }
}

// --- 8. the machine entry lists every page -------------------------------
// llms.txt is how an agent takes the site without crawling it. A page missing
// from it is a page the site does not admit to having.
const llms = rel.includes('llms.txt') ? await readText(join(DIST, 'llms.txt')) : ''
if (!llms) {
  fail('llms', 'dist/llms.txt is empty or missing (see scripts/postbuild.mjs)')
} else {
  for (const file of contentFiles) {
    const route = relative('src/content', file).replace(/\.md$/, '')
    if (!llms.includes(`/${route}/)`)) {
      fail('llms', `dist/llms.txt does not list /${route}`)
    }
  }
  for (const anchor of ['## For agents', '## Invariants', '## Build and verify', '## Isotope shortcuts']) {
    if (!llms.includes(anchor)) fail('llms', `dist/llms.txt is missing the "${anchor}" section`)
  }
}

// --- 9. an isotope's kit is present ---------------------------------------
// An isotope page documents files; a documented file that is missing is a page
// that teaches something unbuildable. The chart derivation is cornichon's kit,
// so these three paths are the page's receipt.
for (const required of ['scripts/chart-data.mjs', 'src/data/charts.json', 'src/pages/Charts.tsx']) {
  try {
    await access(required)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error
    fail('isotopes', `${required} is missing — the cornichon isotope documents it`)
  }
}

// Any example kit that is present must still parse as JSON.
try {
  const examples = await walk('examples')
  for (const file of examples.filter((f) => f.endsWith('.json'))) {
    try {
      JSON.parse(await readText(file))
    } catch (error) {
      fail('examples', `${file} is not valid JSON: ${error.message}`)
    }
  }
} catch (error) {
  if (!error || error.code !== 'ENOENT') throw error
}

// --- 10. declared interventions are well formed ---------------------------
// The record cannot detect an unplugged freezer, so the homeowner declares it.
// A declaration that is malformed, duplicated, or missing from the published
// universe is a chart that quietly omits an action the person took — the exact
// failure this file exists to prevent.
const interventionText = await readText('src/data/interventions.json').catch(() => '')
if (!interventionText) {
  fail('interventions', 'src/data/interventions.json is missing')
} else {
  try {
    const payload = JSON.parse(interventionText)
    if (payload.schema !== 'kb-energy-interventions/1') {
      fail('interventions', `schema is "${payload.schema}", expected kb-energy-interventions/1`)
    }
    const declared = Array.isArray(payload.interventions) ? payload.interventions : null
    if (!declared) {
      fail('interventions', '"interventions" is not an array')
    } else {
      const seen = new Set()
      const universe = JSON.parse((await readText('public/data/universes/energy.json')) || '{"temporalStructure":{"keyframes":[]}}')
      const keyframeIds = new Set((universe.temporalStructure?.keyframes ?? []).map((k) => k.id))
      const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?[+-]\d{2}:\d{2}$/
      for (const entry of declared) {
        if (!entry.id) fail('interventions', 'an intervention has no id')
        else if (seen.has(entry.id)) fail('interventions', `duplicate id ${entry.id}`)
        else seen.add(entry.id)
        if (!LOCAL.test(entry.at ?? '')) {
          fail('interventions', `${entry.id ?? '(no id)'} does not name a local instant with an offset`)
          continue
        }
        const expected = new Date(entry.at).toISOString().replace(/\.\d{3}Z$/, 'Z')
        if (entry.at_utc !== expected) fail('interventions', `${entry.id} has at_utc ${entry.at_utc}, expected ${expected}`)
        const measured = entry.measured ?? {}
        for (const [key, max] of [['volts', 600], ['amps', 400]]) {
          if (measured[key] !== undefined && !(Number(measured[key]) >= 0 && Number(measured[key]) <= max)) {
            fail('interventions', `${entry.id} has ${key} ${measured[key]}, outside 0..${max}`)
          }
        }
        if (measured.pf !== undefined && !(Number(measured.pf) > 0 && Number(measured.pf) <= 1)) {
          fail('interventions', `${entry.id} has pf ${measured.pf}, outside 0..1`)
        }
        const keyframe = `intervention-${entry.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
        if (!keyframeIds.has(keyframe)) {
          fail('interventions', `${entry.id} has no "${keyframe}" keyframe in the published universe — run npm run universes`)
        }
      }
    }
  } catch (error) {
    fail('interventions', `src/data/interventions.json is not valid: ${error.message}`)
  }
}

// --- 11. the tariff is a supplied sheet, not a guess -----------------------
// Every dollar on /charts comes from this file. A missing season, or a plan
// without a price, would silently become zero somewhere downstream; refuse it.
try {
  const rates = JSON.parse(await readText('src/data/rates.json'))
  if (rates.schema !== 'kb-energy-rates/1') fail('tariff', `schema is "${rates.schema}"`)
  for (const season of ['summer', 'winter']) {
    const tou = rates.plans?.tou?.[season]
    if (!tou || !(tou.on_peak >= 0) || !(tou.off_peak >= 0)) {
      fail('tariff', `no on/off-peak prices for ${season}`)
    }
    if (!(rates.plans?.flat?.[season] >= 0)) fail('tariff', `no flat price for ${season}`)
  }
  if (!rates.as_of || !rates.source) fail('tariff', 'the sheet has no as_of date or source')
  if (!Array.isArray(rates.seasons?.summer) || !Array.isArray(rates.seasons?.winter)) {
    fail('tariff', 'the season months are not declared')
  }
} catch (error) {
  fail('tariff', `src/data/rates.json is not usable: ${error.message}`)
}

// --- 12. seeds are declared, populated and resolvable ---------------------
// A seed promises an audience an entrance. The registry is TypeScript, so it is
// read as text here: ids and entry routes, then cross-checked against the pages
// that declare membership in frontmatter.
const seedsSource = await readText('src/lib/seeds.ts').catch(() => '')
const seedIds = [...seedsSource.matchAll(/^\s{4}id: '([^']+)'/gm)].map((m) => m[1])
const seedEntries = [...seedsSource.matchAll(/^\s{4}entry: '([^']+)'/gm)].map((m) => m[1])
const seedRungs = [...seedsSource.matchAll(/^\s{4}rung: (-?\d+),/gm)].map((m) => Number(m[1]))
const seedLaterals = [...seedsSource.matchAll(/^\s{4}lateral: true,/gm)].length

if (!seedIds.length) fail('seeds', 'no seeds found in src/lib/seeds.ts')

// The ladder: rungs unique, ascending in file order, lateral seeds last.
for (let i = 1; i < seedRungs.length; i += 1) {
  if (seedRungs[i] <= seedRungs[i - 1]) {
    fail('seeds', `rungs are out of order: ${seedRungs[i - 1]} then ${seedRungs[i]}`)
  }
}
if (seedLaterals && seedIds.length - seedLaterals !== seedRungs.length) {
  fail('seeds', 'a lateral seed must come after every runged seed')
}

// Each seed's page must appear in the same order as the registry.
const seedPageOrders = seedIds.map((id) => {
  const source = contentFiles.find((f) => f.endsWith(`seeds/${id}.md`))
  if (!source) return Number.NaN
  const order = /^order:\s*(\d+)/m.exec(readFileSync(source, 'utf8'))?.[1]
  return Number(order ?? Number.NaN)
})
for (let i = 1; i < seedPageOrders.length; i += 1) {
  if (!(seedPageOrders[i] > seedPageOrders[i - 1])) {
    fail(
      'seeds',
      `the shelf disagrees with the ladder: ${seedIds[i - 1]} (order ${seedPageOrders[i - 1]}) ` +
        `does not sit before ${seedIds[i]} (order ${seedPageOrders[i]})`,
    )
  }
}

const seedMembers = new Map()
for (const file of contentFiles) {
  const line = /^seeds:\s*(.+)$/m.exec(await readText(file))?.[1]
  if (!line) continue
  for (const id of line.split(',').map((value) => value.trim()).filter(Boolean)) {
    if (!seedIds.includes(id)) fail('seeds', `${file} declares unknown seed "${id}"`)
    seedMembers.set(id, (seedMembers.get(id) ?? 0) + 1)
  }
}

// A site-scoped seed is a view of the whole shelf, so it has no member list.
const scopedSeeds = new Set(
  seedIds.filter((id) => {
    const start = seedsSource.indexOf(`id: '${id}'`)
    const next = seedsSource.indexOf(`id: '`, start + 5)
    return /scope: '(site|entrance)'/.test(seedsSource.slice(start, next === -1 ? undefined : next))
  }),
)

for (const id of seedIds) {
  if (!/^[a-z0-9-]+$/.test(id)) fail('seeds', `seed id "${id}" must be a lowercase slug`)
  if (!seedMembers.get(id) && !scopedSeeds.has(id)) {
    fail('seeds', `seed "${id}" has no page declaring \`seeds: ${id}\``)
  }
  if (!rel.includes(`seeds/${id}/index.html`)) {
    fail('seeds', `seed "${id}" has no page at src/content/seeds/${id}.md`)
  }
}

for (const entry of seedEntries) {
  const route = entry.replace(/\/$/, '') || '/'
  if (!knownRoutes.has(route) && !knownFiles.has(route)) {
    fail('seeds', `seed entrance ${entry} is not a route or a served file`)
  }
}

// --- 13. the satire keeps its promises ------------------------------------
// A page that claims "no CSS" or "no script" is a testable claim. If the claim
// rots, the seed is a lie with a URL.
const bare = await readText('public/bare/index.html').catch(() => '')
const nojs = await readText('public/nojs/index.html').catch(() => '')
if (!bare) {
  fail('satire', 'public/bare/index.html is missing — the no-stylesheet seed points at it')
} else if (/<style|<link[^>]+stylesheet|style=|<script/i.test(bare)) {
  fail('satire', 'public/bare/index.html claims no CSS but contains a style, a stylesheet or a script')
}
if (!nojs) {
  fail('satire', 'public/nojs/index.html is missing — the no-script seed points at it')
} else if (/<script/i.test(nojs)) {
  fail('satire', 'public/nojs/index.html claims no JavaScript but contains a <script>')
}

// --- 14. the deck is a file you could hand over ---------------------------
// It has to open from file:// on a machine that has never seen this project:
// no script, no network, a sane number of slides, and small enough to copy
// without thinking about it.
const deck = await readText('dist/deck.html').catch(() => '')
if (!deck) {
  fail('deck', 'dist/deck.html is missing — scripts/deck.mjs writes it')
} else {
  if (/<script/i.test(deck)) {
    fail('deck', 'dist/deck.html contains a <script> — it must open with no application')
  }
  const slides = (deck.match(/<section/g) ?? []).length
  if (slides < 6) fail('deck', `dist/deck.html has ${slides} slides; the pitch needs at least 6`)
  if (deck.length > 250_000) {
    fail('deck', `dist/deck.html is ${(deck.length / 1024).toFixed(0)}KB — over the 250KB budget`)
  }
  if (!/built \d{4}-\d{2}-\d{2} from [0-9a-f]{4,}/.test(deck)) {
    fail('deck', 'dist/deck.html has no dated commit in its footer — a deck is a claim with a timestamp')
  }
}

// --- 15. one door for agents ----------------------------------------------
// Agent capability varies from a model that can follow one instruction to one
// that will invent a plan. The only thing that serves both is a single, stable
// payload and a single place it is printed. A second payload is a second door.
const srcFiles = await walk('src').catch(() => [])
const tsSources = (
  await Promise.all(srcFiles.filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => readText(f)))
).join('\n')

const payloads = (tsSources.match(/Read https:\/\//g) ?? []).length
if (payloads !== 1) {
  fail('agents', `found ${payloads} agent payload strings in src/ — there must be exactly one`)
}
if (!/export const SITE_HANDOFF/.test(tsSources)) {
  fail('agents', 'SITE_HANDOFF is not exported — the door has no constant')
}
const footer = await readText('src/components/SiteFooter.tsx').catch(() => '')
if (!footer.includes('<AgentCta')) {
  fail('agents', 'SiteFooter does not render the agent call to action')
}

// --- 16. agent-ready: find and read --------------------------------------
// AgentReady's essentials, checked because a claim in a page is worth what the
// build enforces. Act is out of scope: this is a site to read, not a product to
// transact through, so no MCP server or CLI is claimed.
const ORIGIN = 'https://james-gibson.github.io/le.gume-energy'

const robots = await readText('dist/robots.txt').catch(() => '')
if (!/^User-agent: \*/m.test(robots)) {
  fail('agent-ready', 'dist/robots.txt has no wildcard rule — one policy for all agents')
}
if (!robots.includes(`Sitemap: ${ORIGIN}/sitemap.xml`)) {
  fail('agent-ready', 'dist/robots.txt does not point at the sitemap')
}

const sitemap = await readText('dist/sitemap.xml').catch(() => '')
for (const route of ['', ...routes.map((r) => `${r}/`), 'nojs/', 'bare/', 'deck.html']) {
  const loc = route ? `${ORIGIN}/${route}` : `${ORIGIN}/`
  if (!sitemap.includes(`<loc>${loc}</loc>`)) {
    fail('agent-ready', `dist/sitemap.xml is missing ${loc}`)
  }
}

const catalogSource = await readText('dist/.well-known/ai-catalog.json').catch(() => '')
if (!catalogSource) {
  fail('agent-ready', 'dist/.well-known/ai-catalog.json is missing')
} else {
  try {
    const catalog = JSON.parse(catalogSource)
    if (!JSON.stringify(catalog).includes('/llms.txt')) {
      fail('agent-ready', 'the AI catalog does not list llms.txt')
    }
  } catch {
    fail('agent-ready', 'dist/.well-known/ai-catalog.json is not JSON')
  }
}

// AR-READ-01: the answer is in the initial HTML. Every shell must carry its
// page as markup, not only as a script tag that would build it.
const shells = (await walk(DIST)).filter((f) => f.endsWith('index.html') || f.endsWith('404.html'))
if (shells.length < routes.length) {
  fail('agent-ready', `found ${shells.length} HTML shells for ${routes.length} routes`)
}
for (const shell of shells) {
  const html = await readText(shell)
  if (!/<h1[\s>]/.test(html)) {
    fail('agent-ready', `${shell} has no <h1> in the initial HTML — the answer is JavaScript-only`)
  }
}

// --- 17. child seeds ship back -------------------------------------------
// The upstream rule is a norm, not a mechanism — but a norm nobody can find is
// not a norm. The skill states it and this check refuses a build where the
// statement has been deleted during a refactor.
const skill = await readText('.opencode/skills/legume-content/SKILL.md').catch(() => '')
if (!/Child seeds ship back/.test(skill)) {
  fail('upstream', 'the skill no longer states the child-seed upstream rule')
}
if (!/upstream/i.test(skill) || !/isotope/i.test(skill)) {
  fail('upstream', 'the upstream rule no longer mentions isotopes or upstreaming')
}

// --- 18. the feed is generated and complete ------------------------------
// A feed is a build artefact, not a service. If it stops listing a page, the
// claim that a feed needs a garden stops being true here.
const feed = await readText('dist/feed.xml').catch(() => '')
if (!feed) {
  fail('feed', 'dist/feed.xml is missing')
} else {
  for (const route of routes) {
    if (!feed.includes(`${ORIGIN}/${route}/`)) fail('feed', `dist/feed.xml is missing ${route}`)
  }
}

// --- 19. rules.md, the file a child seed defers to -----------------------
// Stable ids, one line each. A child fetches this and records overrides; if the
// ids move, every child's override silently stops matching.
const rulesFile = await readText('dist/rules.md').catch(() => '')
if (!rulesFile) {
  fail('rules', 'dist/rules.md is missing — child seeds have nothing to defer to')
} else {
  for (let i = 1; i <= 10; i += 1) {
    const id = `RULES-${String(i).padStart(2, '0')}`
    if (!rulesFile.includes(`${id}:`)) fail('rules', `dist/rules.md does not define ${id}`)
  }
  if (!/^version: \S+/m.test(rulesFile)) fail('rules', 'dist/rules.md has no version line')
}

// --- 20. the publish workflow runs on current action runtimes --------------
// RULES-10. A step pinned to an action major whose runtime is a deprecated Node
// warns on every run and will eventually stop. Bump this map when GitHub moves
// the runtime; the rule arrives through `upstream/rules.md`, so the vendored
// copy and this check move in the same commit.
const NODE_LTS_ACTION_MAJORS = {
  checkout: 5,
  'setup-node': 5,
  'configure-pages': 6,
  'upload-pages-artifact': 5,
  'deploy-pages': 5,
  'upload-artifact': 6,
  'download-artifact': 7,
}
const workflowDir = '.github/workflows'
let workflowFiles = []
try {
  workflowFiles = (await readdir(workflowDir)).filter((file) => /\.ya?ml$/.test(file))
} catch {
  workflowFiles = []
}
if (!workflowFiles.length) {
  fail('workflow', 'no .github/workflows/*.yml — the deploy is not checked in')
}
for (const name of workflowFiles) {
  const workflow = await readText(join(workflowDir, name))
  for (const match of workflow.matchAll(/uses:\s*actions\/([a-z0-9-]+)@v(\d+)/g)) {
    const minimum = NODE_LTS_ACTION_MAJORS[match[1]]
    if (minimum && Number(match[2]) < minimum) {
      fail(
        'workflow',
        `${name}: actions/${match[1]}@v${match[2]} runs on an older Node; use v${minimum} or later (RULES-10)`,
      )
    }
  }
}

// --- 21. the rotation record is served, and it is the ledger's state --------
// The seed decides its updates from `upstream/rotations.jsonl`. Publishing that
// decision is what makes "this seed manages its own updates" checkable rather
// than asserted, and comparing it here means the page and the ledger cannot
// disagree about the rung.
const ledger = readState()
const publishedRotation = JSON.parse((await readText(join(DIST, 'rotations.json'))) || 'null')
if (!publishedRotation) {
  fail('rotation', 'dist/rotations.json is not published — the build did not copy the record')
} else {
  if (publishedRotation.state !== ledger.state) {
    fail('rotation', `the site publishes ${publishedRotation.state} while the ledger derives ${ledger.state}`)
  }
  if ((publishedRotation.head ?? null) !== (ledger.head ?? null)) {
    fail('rotation', `the site publishes head ${publishedRotation.head ?? 'none'} while the ledger is at ${ledger.head ?? 'none'}`)
  }
  if (publishedRotation.rotations !== ledger.rotations) {
    fail('rotation', `the site publishes ${publishedRotation.rotations} rotation(s) while the ledger holds ${ledger.rotations}`)
  }
  if (ledger.gaps.length) fail('rotation', `the id sequence has a gap: ${ledger.gaps.join(', ')}`)
}

// --- 22. size sanity ------------------------------------------------------
const total = (await Promise.all(files.map(async (f) => (await stat(f)).size))).reduce(
  (a, b) => a + b,
  0,
)
const budgetMb = 10
if (total > budgetMb * 1024 * 1024) {
  fail('size', `dist/ is ${(total / 1024 / 1024).toFixed(1)}MB, over the ${budgetMb}MB budget`)
}
notes.push(`${rel.length} files, ${(total / 1024).toFixed(0)}KB total`)

// --- report ---------------------------------------------------------------
if (failures.length) {
  console.error('guard: refused to publish\n')
  for (const { check, detail } of failures) console.error(`  [${check}] ${detail}`)
  console.error('\nNothing was published. Fix the checks above and rebuild.')
  process.exit(1)
}

console.log(`guard: clean — ${notes.join(', ')}`)

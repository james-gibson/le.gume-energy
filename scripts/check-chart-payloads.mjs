#!/usr/bin/env node
/**
 * Chart payload check.
 *
 * Every chart has a table in the rendered page: a chart is a view, and the
 * table is the payload an extractor can read without a renderer. This guard
 * keeps a new chart from shipping as SVG only.
 *
 *   node scripts/check-chart-payloads.mjs dist
 *   node scripts/check-chart-payloads.mjs --self-test
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const EXPECTED = [
  'recent',
  'interventions',
  'changes',
  'windows',
  'monthly',
  'yearly',
  'diurnal',
  'tou',
  'residuals',
  'histogram',
  'curve',
  'self',
  'balance',
  'touDays',
  'pricing',
  'spread',
  'netbill',
  'usedVsExported',
  'breakeven',
  'payback',
  'shift',
]

function audit(html) {
  const findings = []
  for (const chart of EXPECTED) {
    const marker = html.indexOf(`data-chart="${chart}"`)
    if (marker === -1) {
      findings.push(`${chart}: no data-chart marker`)
      continue
    }
    const next = html.indexOf('data-chart="', marker + 1)
    const block = html.slice(marker, next === -1 ? undefined : next)
    if (!block.includes('<table')) findings.push(`${chart}: no table`)
    if (!block.includes('<caption')) findings.push(`${chart}: no caption`)
  }
  return findings
}

const args = process.argv.slice(2)
if (args.includes('--self-test')) {
  const findings = audit('<div data-chart="recent"></div>')
  if (!findings.some((finding) => finding.includes('no table'))) {
    console.error('chart-payloads: self-test did not fail a chart with no table')
    process.exit(1)
  }
  console.log(`chart-payloads: self-test caught ${findings.length} finding(s)`)
  process.exit(0)
}

const root = args.find((arg) => !arg.startsWith('--')) ?? 'dist'
const file = join(root, 'charts', 'index.html')
if (!existsSync(file)) {
  console.error(`chart-payloads: ${file} does not exist — build first`)
  process.exit(2)
}

const html = readFileSync(file, 'utf8')
const findings = audit(html)
for (const finding of findings) console.log(`  CHART ${finding}`)
console.log(
  `\nchart-payloads: ${EXPECTED.length} chart(s), ${findings.length} finding(s)`,
)
process.exit(findings.length ? 1 : 0)

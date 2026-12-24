// ASI hazard scanner for the extension scripts (heuristic static check).
// Flags a line that ends with a closing token (')', ']', '}', '`') without ';'
// when the next significant line starts with '(','[','`','+','-','/' — JavaScript ASI
// would join them into a call/index/expression.
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HAZARD_START = /^[([`+\-\/]/
const CLOSERS = ') ] } `'.replaceAll(' ', '')

export function scanAsiHazards(file) {
  const lines = readFileSync(file, 'utf8').split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue
    if (/[;,{:]$/.test(trimmed) || trimmed.endsWith('=>')) continue
    if (!CLOSERS.includes(trimmed[trimmed.length - 1])) continue
    let j = i + 1
    while (j < lines.length) {
      const t = lines[j].trim()
      if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) { j++; continue }
      break
    }
    if (j >= lines.length) continue
    const next = lines[j].trim()
    if (HAZARD_START.test(next)) out.push({ line: i + 1, text: trimmed.slice(-100), nextLine: j + 1, next: next.slice(0, 100) })
  }
  return out
}

export function scanExtensionScripts(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
  return files.flatMap((f) => scanAsiHazards(path.join(dir, f)).map((h) => ({ file: f, ...h })))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const dir = path.join(here, '..', 'extension')
  const files = readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
  const hazards = scanExtensionScripts(dir)
  if (hazards.length) { console.log('PHASE0_ASI_HAZARDS ' + JSON.stringify(hazards)); process.exit(1) }
  console.log('PHASE0_ASI_CHECK_OK ' + JSON.stringify({ files, hazards: 0 }))
}

// Top-level definitions per language, close to ponytail-map.js, plus plain JS functions and generator methods.
// shortcut: regex, not a parser; nested and dynamic definitions are missed. Use tree-sitter if it matters.
/** @type {[string[], RegExp[]][]} */
const DEFS = [
  [['.py'], [/^(?:async\s+)?def\s+([A-Za-z]\w*)/gm, /^class\s+([A-Za-z]\w*)/gm]],
  [['.js', '.jsx', '.ts', '.tsx', '.mjs', '.mjsx', '.mts', '.mtsx', '.cjs', '.cjsx', '.cts', '.ctsx'], [
    /^export\s+(?:default\s+)?(?:async\s+)?(?:function(?:\s*\*\s*|\s+)|(?:class|const|let|var)\s+)([A-Za-z_$][\w$]*)/gm,
    /^(?:async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)/gm,
    /^(?:async\s+)?\*\s*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm,
  ]],
  [['.go'], [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z]\w*)/gm]],
  [['.rs'], [/^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/gm]],
  [['.rb'], [/^\s*def\s+(?:self\.)?([A-Za-z]\w*[?!]?)/gm]],
]

// Lines worth a closer look; the per-language regexes above decide.
export const GREP_DEFS = '^[[:space:]]*((export|async|def|class|function|func|pub|fn)[[:space:]]|function\\*|\\*)'

// These are the band's case-sensitive globs even when the calling shell treats paths differently.
export const DEF_PATH_ENV = { GIT_LITERAL_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' }

const extensions = DEFS.flatMap(([exts]) => exts)
// Match complete suffixes so names like pricing.min.limit.ts still reach parseDefs.
export const DEF_PATHS = [
  ...extensions.flatMap(ext => [`:(glob)**/*${ext}`, `:(exclude,glob)**/*.min${ext}`]),
  ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/vendor/**', ':(exclude,glob)**/dist/**',
]

/** @param {string} file */
export function definitionRules(file) {
  const ext = file.slice(file.lastIndexOf('.'))
  return DEFS.find(([exts]) => exts.includes(ext))?.[1]
}

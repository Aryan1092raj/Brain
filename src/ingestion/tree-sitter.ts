import Parser from 'tree-sitter'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let TS: any
try {
  const mod = await import('tree-sitter-typescript')
  TS = mod.default?.typescript ?? mod.typescript ?? mod.default ?? mod
} catch (err) {
  console.warn('[brain] tree-sitter-typescript unavailable, TS/TSX parsing disabled')
  TS = null
}
import JavaScript from 'tree-sitter-javascript'
import Python from 'tree-sitter-python'
import fs from 'node:fs/promises'
import type { FileChange } from './diff-parser.js'
import { getKuzuClient } from '../graph/client.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Language = any

export type SymbolKind = 'function' | 'class' | 'interface' | 'type' | 'variable' | 'import'

export interface ExtractedSymbol {
  name: string
  kind: SymbolKind
  lineStart: number
  lineEnd: number
  isExported: boolean
  calls: string[]
}

export interface SymbolDelta {
  file: string
  language: string
  added: ExtractedSymbol[]
  removed: ExtractedSymbol[]
  modified: ExtractedSymbol[]
  importsAdded: string[]
  importsRemoved: string[]
}

const PARSERS: Map<string, Parser> = new Map()

const SUPPORTED_LANGUAGES = new Set(['typescript', 'tsx', 'javascript', 'python'])

function getParser(language: string): Parser | undefined {
  if (PARSERS.has(language)) return PARSERS.get(language)!
  if (!SUPPORTED_LANGUAGES.has(language)) {
    console.warn(`[brain] unsupported language: ${language} — skipping symbol extraction`)
    return undefined
  }
  if ((language === 'typescript' || language === 'tsx') && !TS) {
    console.warn(`[brain] ${language} parser unavailable`)
    return undefined
  }
  const p = new Parser()
  if (language === 'typescript' || language === 'tsx') p.setLanguage(TS as Language)
  else if (language === 'javascript') p.setLanguage(JavaScript as Language)
  else if (language === 'python') p.setLanguage(Python as Language)
  PARSERS.set(language, p)
  return p
}

export interface ExistingSymbol { name: string; kind: string; line_start: number; line_end: number; is_exported: boolean }

/** One query that returns every known symbol for a repo, grouped by file path. */
export async function loadExistingSymbols(repo: string): Promise<Map<string, ExistingSymbol[]>> {
  const rows = await getKuzuClient().query<ExistingSymbol & { path: string }>(
    `MATCH (f:File {repo: $repo})-[:Contains]->(s:Symbol)
     RETURN f.path AS path, s.name AS name, s.kind AS kind, s.line_start AS line_start, s.line_end AS line_end, s.is_exported AS is_exported`,
    { repo },
  )
  const byFile = new Map<string, ExistingSymbol[]>()
  for (const { path, ...sym } of rows) {
    const list = byFile.get(path)
    if (list) list.push(sym)
    else byFile.set(path, [sym])
  }
  return byFile
}

export async function extractSymbolDelta(
  change: FileChange,
  language: string,
  repoPath: string,
  preloaded?: Map<string, ExistingSymbol[]>,
): Promise<SymbolDelta> {
  const filePath = `${repoPath}/${change.path}`

  // Helper to retrieve existing symbols from Kuzu
  const fetchExistingSymbols = async (): Promise<ExistingSymbol[]> => {
    if (preloaded) return preloaded.get(change.path) ?? []
    try {
      const db = getKuzuClient()
      const rows = await db.query<{
        name: string
        kind: string
        line_start: number
        line_end: number
        is_exported: boolean
      }>(
        `MATCH (f:File {path: $path})-[:Contains]->(s:Symbol)
         RETURN s.name AS name, s.kind AS kind, s.line_start AS line_start, s.line_end AS line_end, s.is_exported AS is_exported`,
        { path: change.path }
      )
      return rows
    } catch {
      return []
    }
  }

  if (change.status === 'removed') {
    const existing = await fetchExistingSymbols()
    const removed: ExtractedSymbol[] = existing.map(e => ({
      name: e.name,
      kind: e.kind as SymbolKind,
      lineStart: Number(e.line_start),
      lineEnd: Number(e.line_end),
      isExported: Boolean(e.is_exported),
      calls: []
    }))
    return { file: change.path, language, added: [], removed, modified: [], importsAdded: [], importsRemoved: [] }
  }

  const parser = getParser(language)
  if (!parser) {
    return emptyDelta(change.path, language)
  }

  let source: string
  try {
    source = await fs.readFile(filePath, 'utf-8')
  } catch {
    return emptyDelta(change.path, language)
  }

  const tree = parser.parse(source)
  const symbols = walkTree(tree.rootNode, source, language)

  const existing = await fetchExistingSymbols()

  const added: ExtractedSymbol[] = []
  const removed: ExtractedSymbol[] = []
  const modified: ExtractedSymbol[] = []

  const existingMap = new Map(existing.map(s => [s.name, s]))
  const parsedMap = new Map(symbols.symbols.map(s => [s.name, s]))

  // Classify added and modified
  for (const sym of symbols.symbols) {
    const exist = existingMap.get(sym.name)
    if (!exist) {
      added.push(sym)
    } else {
      const isModified =
        exist.kind !== sym.kind ||
        Number(exist.line_start) !== sym.lineStart ||
        Number(exist.line_end) !== sym.lineEnd ||
        Boolean(exist.is_exported) !== sym.isExported

      if (isModified) {
        modified.push(sym)
      }
    }
  }

  // Classify removed
  for (const exist of existing) {
    if (!parsedMap.has(exist.name)) {
      removed.push({
        name: exist.name,
        kind: exist.kind as SymbolKind,
        lineStart: Number(exist.line_start),
        lineEnd: Number(exist.line_end),
        isExported: Boolean(exist.is_exported),
        calls: []
      })
    }
  }

  return {
    file: change.path,
    language,
    added,
    removed,
    modified,
    importsAdded: symbols.imports,
    importsRemoved: [],
  }
}

interface WalkResult {
  symbols: ExtractedSymbol[]
  imports: string[]
}

function walkTree(node: Parser.SyntaxNode, source: string, _language: string): WalkResult {
  const symbols: ExtractedSymbol[] = []
  const imports: string[] = []

  function walk(n: Parser.SyntaxNode) {
    switch (n.type) {
      case 'function_declaration':
      case 'function_definition':
      case 'method_definition': {
        const nameNode = n.childForFieldName('name')
        const name = nameNode?.text ?? '<anonymous>'
        symbols.push({ name, kind: 'function', lineStart: n.startPosition.row + 1, lineEnd: n.endPosition.row + 1, isExported: hasExportModifier(n), calls: extractCalls(n) })
        break
      }
      case 'class_declaration':
      case 'class_definition': {
        const nameNode = n.childForFieldName('name')
        const name = nameNode?.text ?? '<anonymous>'
        symbols.push({ name, kind: 'class', lineStart: n.startPosition.row + 1, lineEnd: n.endPosition.row + 1, isExported: hasExportModifier(n), calls: [] })
        break
      }
      case 'interface_declaration': {
        const nameNode = n.childForFieldName('name')
        const name = nameNode?.text ?? '<anonymous>'
        symbols.push({ name, kind: 'interface', lineStart: n.startPosition.row + 1, lineEnd: n.endPosition.row + 1, isExported: hasExportModifier(n), calls: [] })
        break
      }
      case 'import_statement':
      case 'import_from_statement': {
        const src = extractImportSource(n)
        if (src) imports.push(src)
        break
      }
    }
    for (const child of n.children) walk(child)
  }

  walk(node)
  return { symbols, imports }
}

function hasExportModifier(node: Parser.SyntaxNode): boolean {
  if (node.children.some(c => c.type === 'export' || c.text === 'export')) {
    return true
  }
  let p = node.parent
  while (p) {
    if (p.type === 'export_statement') return true
    if (p.type === 'statement_block' || p.type === 'program') break
    p = p.parent
  }
  return false
}

function extractCalls(node: Parser.SyntaxNode): string[] {
  const calls: string[] = []
  function walk(n: Parser.SyntaxNode) {
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function')
      if (fn?.text) calls.push(fn.text.split('.').pop() ?? fn.text)
    }
    for (const c of n.children) walk(c)
  }
  walk(node)
  return [...new Set(calls)]
}

function extractImportSource(node: Parser.SyntaxNode): string | null {
  for (const c of node.children) {
    if (c.type === 'string' || c.type === 'string_literal') return c.text.replace(/['"]/g, '')
  }
  return null
}

function emptyDelta(file: string, language: string): SymbolDelta {
  return { file, language, added: [], removed: [], modified: [], importsAdded: [], importsRemoved: [] }
}

export function getSkeletonCode(source: string, language: string): string {
  const parser = getParser(language)
  if (!parser) return source

  const tree = parser.parse(source)
  const ranges: Array<{ start: number; end: number; replacement: string }> = []

  function walk(node: Parser.SyntaxNode) {
    const parentType = node.parent?.type

    const isJSFunctionBlock =
      node.type === 'statement_block' &&
      (parentType === 'function_declaration' ||
       parentType === 'function_definition' ||
       parentType === 'method_definition' ||
       parentType === 'arrow_function' ||
       parentType === 'generator_function');

    const isPythonFunctionBlock =
      node.type === 'block' &&
      (parentType === 'function_definition' ||
       parentType === 'class_definition');

    if (isJSFunctionBlock) {
      ranges.push({
        start: node.startIndex,
        end: node.endIndex,
        replacement: '{ /* implementation omitted */ }'
      })
      return
    } else if (isPythonFunctionBlock && parentType === 'function_definition') {
      ranges.push({
        start: node.startIndex,
        end: node.endIndex,
        replacement: ':\n    ...'
      })
      return
    }

    for (const child of node.children) {
      walk(child)
    }
  }

  walk(tree.rootNode)

  // Sort ranges in descending order to slice correctly from back to front
  ranges.sort((a, b) => b.start - a.start)

  let result = source
  for (const r of ranges) {
    result = result.slice(0, r.start) + r.replacement + result.slice(r.end)
  }

  return result
}
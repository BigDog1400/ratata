import { useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode, Ref } from 'react'
import type { SqlTableSchema } from '../../api'

const SQL_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'GROUP',
  'BY',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'OUTER',
  'CROSS',
  'ON',
  'AS',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'TRUE',
  'FALSE',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'DISTINCT',
  'HAVING',
  'UNION',
  'ALL',
  'WITH',
  'ASC',
  'DESC',
  'BETWEEN',
  'LIKE',
  'EXISTS',
  'CAST',
  'COALESCE',
])

const SQL_FUNCTIONS = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'ROUND',
  'LOWER',
  'UPPER',
  'LENGTH',
  'SUBSTR',
  'TRIM',
  'DATE',
  'TIME',
  'DATETIME',
  'STRFTIME',
  'UNIXEPOCH',
  'JSON_EXTRACT',
  'JSON_TYPE',
  'JSON_EACH',
  'JSON_TREE',
  'JSON_ARRAY_LENGTH',
  'ABS',
  'IFNULL',
  'NULLIF',
])

const COMPLETION_KEYWORDS: readonly string[] = [
  ...Array.from(SQL_KEYWORDS),
  ...Array.from(SQL_FUNCTIONS),
]

function tokenizeSql(source: string): ReactNode[] {
  const tokens: ReactNode[] = []
  const pattern = /(--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_$]*\b|[^\s])/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  let key = 0

  while ((match = pattern.exec(source)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(source.slice(lastIndex, match.index))
    }
    const text = match[0]
    if (text.startsWith('--') || text.startsWith('/*')) {
      tokens.push(
        <span key={key++} style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>
          {text}
        </span>,
      )
    } else if (text.startsWith("'")) {
      tokens.push(
        <span key={key++} style={{ color: 'var(--success-fg)' }}>
          {text}
        </span>,
      )
    } else if (/^\d/.test(text)) {
      tokens.push(
        <span key={key++} style={{ color: 'var(--warning-fg)' }}>
          {text}
        </span>,
      )
    } else if (/^[A-Za-z_]/.test(text)) {
      const upper = text.toUpperCase()
      if (SQL_KEYWORDS.has(upper)) {
        tokens.push(
          <span key={key++} style={{ color: 'var(--accent-fg)', fontWeight: 500 }}>
            {text}
          </span>,
        )
      } else if (SQL_FUNCTIONS.has(upper)) {
        tokens.push(
          <span key={key++} style={{ color: 'var(--info-fg)' }}>
            {text}
          </span>,
        )
      } else {
        tokens.push(text)
      }
    } else {
      tokens.push(
        <span key={key++} style={{ color: 'var(--text-secondary)' }}>
          {text}
        </span>,
      )
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < source.length) {
    tokens.push(source.slice(lastIndex))
  }
  // Keep final newline height in sync with textarea
  if (source.endsWith('\n')) {
    tokens.push(' ')
  }
  return tokens
}

interface WordContext {
  readonly prefix: string
  readonly start: number
  readonly end: number
}

function getWordBeforeCursor(text: string, cursor: number): WordContext {
  let start = cursor
  while (start > 0 && /[A-Za-z0-9_$.]/.test(text[start - 1]!)) {
    start -= 1
  }
  const raw = text.slice(start, cursor)
  const dotIdx = raw.lastIndexOf('.')
  if (dotIdx >= 0) {
    return {
      prefix: raw.slice(dotIdx + 1),
      start: start + dotIdx + 1,
      end: cursor,
    }
  }
  return { prefix: raw, start, end: cursor }
}

export interface SqlEditorProps {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly onRun: () => void
  readonly tables?: readonly SqlTableSchema[]
  readonly height?: number
  readonly textareaRef?: Ref<HTMLTextAreaElement>
}

export function SqlEditor({
  value,
  onChange,
  onRun,
  tables = [],
  height = 176,
  textareaRef,
}: SqlEditorProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null)
  const preRef = useRef<HTMLPreElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)

  const [suggestOpen, setSuggestOpen] = useState(false)
  const [suggestIdx, setSuggestIdx] = useState(0)
  const [cursorPos, setCursorPos] = useState(0)

  useImperativeHandle(textareaRef, () => internalRef.current as HTMLTextAreaElement)

  const lines = useMemo(() => Math.max(1, value.split('\n').length), [value])
  const highlighted = useMemo(() => tokenizeSql(value), [value])

  const wordCtx = useMemo(() => getWordBeforeCursor(value, cursorPos), [value, cursorPos])

  const suggestions = useMemo(() => {
    const prefix = wordCtx.prefix.trim().toLowerCase()
    if (prefix.length < 2) return []
    const items: { readonly label: string; readonly kind: 'table' | 'column' | 'keyword' }[] = []
    const seen = new Set<string>()
    for (const table of tables) {
      if (table.name.toLowerCase().startsWith(prefix) && !seen.has(table.name)) {
        seen.add(table.name)
        items.push({ label: table.name, kind: 'table' })
      }
      for (const col of table.columns) {
        if (col.name.toLowerCase().startsWith(prefix) && !seen.has(col.name)) {
          seen.add(col.name)
          items.push({ label: col.name, kind: 'column' })
        }
      }
    }
    for (const kw of COMPLETION_KEYWORDS) {
      if (kw.toLowerCase().startsWith(prefix) && !seen.has(kw)) {
        seen.add(kw)
        items.push({ label: kw, kind: 'keyword' })
      }
    }
    return items.slice(0, 8)
  }, [wordCtx.prefix, tables])

  const syncScroll = () => {
    const ta = internalRef.current
    if (ta === null) return
    if (preRef.current !== null) {
      preRef.current.scrollTop = ta.scrollTop
      preRef.current.scrollLeft = ta.scrollLeft
    }
    if (gutterRef.current !== null) {
      gutterRef.current.scrollTop = ta.scrollTop
    }
  }

  const acceptSuggestion = (label: string) => {
    const next = `${value.slice(0, wordCtx.start)}${label}${value.slice(wordCtx.end)}`
    onChange(next)
    setSuggestOpen(false)
    setSuggestIdx(0)
    const nextCaret = wordCtx.start + label.length
    requestAnimationFrame(() => {
      const ta = internalRef.current
      if (ta !== null) {
        ta.focus()
        ta.setSelectionRange(nextCaret, nextCaret)
        setCursorPos(nextCaret)
      }
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      setSuggestOpen(false)
      onRun()
      return
    }
    if (suggestOpen && suggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setSuggestIdx((prev) => (prev + 1) % suggestions.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setSuggestIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length)
        return
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault()
        const picked = suggestions[suggestIdx]
        if (picked !== undefined) {
          acceptSuggestion(picked.label)
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSuggestOpen(false)
        return
      }
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      const ta = event.currentTarget
      const start = ta.selectionStart ?? value.length
      const end = ta.selectionEnd ?? start
      const next = `${value.slice(0, start)}  ${value.slice(end)}`
      onChange(next)
      requestAnimationFrame(() => {
        ta.setSelectionRange(start + 2, start + 2)
        setCursorPos(start + 2)
      })
    }
  }

  return (
    <div
      className="relative flex w-full overflow-hidden rounded-md border focus-within:outline focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-[var(--accent)]"
      style={{
        height: `${height}px`,
        backgroundColor: 'var(--bg-input)',
        borderColor: 'var(--border-default)',
      }}
      translate="no"
    >
      <div
        ref={gutterRef}
        aria-hidden="true"
        className="w-10 shrink-0 overflow-hidden border-r py-2.5 pr-2 text-right font-mono text-xs leading-[20px] select-none tabular-nums"
        style={{
          borderColor: 'var(--border-subtle)',
          backgroundColor: 'var(--bg-surface)',
          color: 'var(--text-muted)',
        }}
      >
        {Array.from({ length: lines }, (_, i) => (
          <div key={i}>{i + 1}</div>
        ))}
      </div>

      <div className="relative min-w-0 flex-1 overflow-hidden">
        <pre
          ref={preRef}
          aria-hidden="true"
          className="pointer-events-none m-0 h-full w-full overflow-hidden px-3 py-2.5 font-mono text-xs leading-[20px] whitespace-pre"
          style={{
            color: 'var(--text-primary)',
            tabSize: 2,
          }}
        >
          {highlighted}
        </pre>

        <textarea
          ref={internalRef}
          aria-label="SQL query editor"
          name="sql-query-editor"
          autoComplete="off"
          spellCheck={false}
          wrap="off"
          className="rt-scrollbar absolute inset-0 m-0 h-full w-full resize-none border-0 bg-transparent px-3 py-2.5 font-mono text-xs leading-[20px] whitespace-pre focus-visible:outline-none"
          style={{
            color: 'transparent',
            caretColor: 'var(--text-primary)',
            tabSize: 2,
          }}
          value={value}
          onScroll={syncScroll}
          onBlur={() => setSuggestOpen(false)}
          onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? 0)}
          onChange={(e) => {
            onChange(e.target.value)
            const pos = e.target.selectionStart ?? e.target.value.length
            setCursorPos(pos)
            setSuggestOpen(true)
            setSuggestIdx(0)
          }}
          onKeyDown={handleKeyDown}
        />
      </div>

      {suggestOpen && suggestions.length > 0 ? (
        <ul
          role="listbox"
          aria-label="SQL autocomplete suggestions"
          className="rt-popover absolute right-3 bottom-2 z-30 w-56 rounded-md p-1 font-mono text-xs"
        >
          {suggestions.map((item, idx) => (
            <li
              key={`${item.kind}-${item.label}`}
              role="option"
              aria-selected={idx === suggestIdx}
              onMouseDown={(e) => {
                e.preventDefault()
                acceptSuggestion(item.label)
              }}
              className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1"
              style={{
                backgroundColor: idx === suggestIdx ? 'var(--bg-hover)' : 'transparent',
                color: 'var(--text-primary)',
              }}
            >
              <span className="truncate">{item.label}</span>
              <span className="shrink-0 text-[10px] uppercase" style={{ color: 'var(--text-muted)' }}>
                {item.kind}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

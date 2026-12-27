import type { WebReplayMaskInputOptions, WebReplayStartOptions } from '../types.js'

export const MASKED_PLACEHOLDER = '***'
export const DEFAULT_BLOCK_CLASS = 'ratata-block'
export const DEFAULT_MASK_TEXT_CLASS = 'ratata-mask'
export const DEFAULT_BLOCK_SELECTOR = '.ratata-block, [data-ratata-block], [data-sensitive]'
export const DEFAULT_MASK_TEXT_SELECTOR =
  '.ratata-mask, [data-ratata-mask], .ratata-block, [data-ratata-block], [data-sensitive]'
export const DEFAULT_CHECKOUT_EVERY_NMS = 300_000
export const DEFAULT_CHECKOUT_EVERY_NTH = 500

export const ALL_MASKED_INPUT_OPTIONS: Readonly<WebReplayMaskInputOptions> = {
  color: true,
  date: true,
  'datetime-local': true,
  email: true,
  month: true,
  number: true,
  range: true,
  search: true,
  tel: true,
  text: true,
  time: true,
  url: true,
  week: true,
  textarea: true,
  select: true,
  password: true,
}

const KNOWN_INPUT_TYPES = new Set([
  'color',
  'date',
  'datetime-local',
  'email',
  'month',
  'number',
  'range',
  'search',
  'tel',
  'text',
  'time',
  'url',
  'week',
  'password',
])
const EXEMPT_INPUT_TYPES = new Set(['radio', 'checkbox', 'submit', 'button', 'reset', 'image'])
const LAYOUT_ATTRS = new Set(['class', 'rr_width', 'rr_height'])
const SENSITIVE_TEXT_ATTRS = new Set([
  'placeholder',
  'aria-label',
  'aria-description',
  'aria-valuetext',
  'title',
  'alt',
  'label',
])

export interface RrwebNodeLike {
  readonly type: number
  readonly id?: number
  readonly tagName?: string
  readonly attributes?: Readonly<Record<string, unknown>>
  readonly childNodes?: ReadonlyArray<RrwebNodeLike>
  readonly textContent?: string
  readonly [key: string]: unknown
}

export interface RrwebEventLike {
  readonly type: number
  readonly timestamp: number
  readonly data: unknown
  readonly delay?: number
}

export interface SanitizePolicy {
  readonly maskAllInputs: boolean
  readonly maskInputOptions: Readonly<WebReplayMaskInputOptions>
  readonly maskInputFn: (text: string, element?: unknown) => string
  readonly maskTextFn: (text: string, element?: unknown) => string
  readonly blockClass: string
  readonly maskTextClass: string
}

export interface SanitizeState {
  readonly blockedIds: Set<number>
  readonly evictedIds: Set<number>
  readonly maskedIds: Set<number>
  readonly inputIds: Set<number>
  readonly maskedInputIds: Set<number>
  readonly maskedSelectIds: Set<number>
  readonly childrenByParent: Map<number, Set<number>>
  readonly parentByChild: Map<number, number>
}

export interface LiveNodeMatcher {
  isBlocked(id: number): boolean
  isMasked(id: number): boolean
  isMaskedInput?(id: number): boolean
}

export function createSanitizeState(): SanitizeState {
  return {
    blockedIds: new Set<number>(),
    evictedIds: new Set<number>(),
    maskedIds: new Set<number>(),
    inputIds: new Set<number>(),
    maskedInputIds: new Set<number>(),
    maskedSelectIds: new Set<number>(),
    childrenByParent: new Map<number, Set<number>>(),
    parentByChild: new Map<number, number>(),
  }
}

export function defaultMaskInputFn(text: string, _element?: unknown): string {
  return text.length === 0 ? '' : MASKED_PLACEHOLDER
}

export function defaultMaskTextFn(text: string, _element?: unknown): string {
  return text.trim().length === 0 ? text : MASKED_PLACEHOLDER
}

function splitBalancedSelectors(input: string, strict = false): string[] {
  const out: string[] = []
  let cur = ''
  let quote: string | null = null
  let escaped = false
  let parenDepth = 0
  let bracketDepth = 0
  let invalid = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (escaped) {
      escaped = false
      cur += ch
      continue
    }
    if (ch === '\\') {
      escaped = true
      cur += ch
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
    } else if (ch === '(') {
      parenDepth++
      cur += ch
    } else if (ch === ')') {
      if (--parenDepth < 0) invalid = true
      cur += ch
    } else if (ch === '[') {
      bracketDepth++
      cur += ch
    } else if (ch === ']') {
      if (--bracketDepth < 0) invalid = true
      cur += ch
    } else if (ch === ',' && parenDepth <= 0 && bracketDepth <= 0) {
      if (!invalid) out.push(cur)
      cur = ''
      parenDepth = 0
      bracketDepth = 0
      invalid = false
    } else {
      cur += ch
    }
  }

  if (!invalid && quote === null && !escaped && parenDepth === 0 && bracketDepth === 0) {
    out.push(cur)
  } else if (strict) {
    return []
  }
  return out
}

const CSS_TRIM_RE = /^[ \t\r\n\f]+|(?<![ \t\r\n\f])[ \t\r\n\f]+$/g
const trimCss = (s: string): string => s.replace(CSS_TRIM_RE, '')

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f\u2028\u2029]/
const TYPE_IDENT_RE = /[A-Za-z_][A-Za-z0-9_\u00a1-\uffff-]*/y
const SUB_IDENT_RE =
  /[.#](?:--|-?(?:[A-Za-z_\u00a1-\uffff]|\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-fA-F])))(?:[A-Za-z0-9_\u00a1-\uffff-]|\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-fA-F]))*/y
const ATTR_SEL_RE =
  /\[[ \t\r\n\f]*(?:--|-?(?:[A-Za-z_\u00a1-\uffff]|\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-fA-F])))(?:[A-Za-z0-9_\u00a1-\uffff-]|\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-fA-F]))*[ \t\r\n\f]*(?:[~|^$*]?=[ \t\r\n\f]*(?:(?:"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*')(?:[ \t\r\n\f]*i)?|(?:--|-?(?:[A-Za-z_\u00a1-\uffff]|\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-fA-F])))(?:[A-Za-z0-9_\u00a1-\uffff-]|\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-fA-F]))*(?:[ \t\r\n\f]+i)?)[ \t\r\n\f]*)?\]/y
const PSEUDO_NAME_RE = /:([A-Za-z][A-Za-z0-9-]*)/y
const WS_STICKY_RE = /[ \t\r\n\f]+/y
const REL_COMB_RE = /^[>+~][ \t\r\n\f]*/
const NTH_ARG_RE = /^(?:odd|even|[+-]?\d*n(?:[ \t\r\n\f]*[+-][ \t\r\n\f]*\d+)?|[+-]?\d+)$/i
const LANG_DIR_ARG_RE = /^[A-Za-z]{2,}(?:-[A-Za-z0-9]+)*$/

const KNOWN_PSEUDO_CLASSES = new Set([
  'any-link',
  'link',
  'visited',
  'target',
  'defined',
  'hover',
  'active',
  'focus',
  'focus-within',
  'focus-visible',
  'scope',
  'root',
  'empty',
  'first-child',
  'last-child',
  'only-child',
  'first-of-type',
  'last-of-type',
  'only-of-type',
  'enabled',
  'disabled',
  'read-only',
  'read-write',
  'placeholder-shown',
  'default',
  'autofill',
  'checked',
  'indeterminate',
  'required',
  'optional',
  'valid',
  'invalid',
  'in-range',
  'out-of-range',
  'open',
  'closed',
  'modal',
  'fullscreen',
  'picture-in-picture',
  'popover-open',
])
const SELECTOR_FUNC_PSEUDOS = new Set(['not', 'is', 'where', 'has'])
const NTH_FUNC_PSEUDOS = new Set([
  'nth-child',
  'nth-last-child',
  'nth-of-type',
  'nth-last-of-type',
])
const LANG_DIR_PSEUDOS = new Set(['lang', 'dir'])

const PAREN_TOKEN_RE = /\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[()]/g

function scanParenEnd(src: string, openIdx: number): number {
  PAREN_TOKEN_RE.lastIndex = openIdx + 1
  let depth = 1
  while (depth > 0) {
    const tok = PAREN_TOKEN_RE.exec(src)![0]
    if (tok === '(') depth++
    else if (tok === ')') depth--
  }
  return PAREN_TOKEN_RE.lastIndex
}

function isValidNonDomSelector(raw: string, allowRelative = false, inHas = false, depth = 0): boolean {
  let ok = depth <= 16 && !CONTROL_CHAR_RE.test(raw)
  let s = trimCss(raw)
  if (allowRelative) s = s.replace(REL_COMB_RE, '')
  if (s.endsWith(',')) ok = false
  const len = s.length
  let i = 0

  const matchAt = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i
    const m = re.exec(s)
    if (m) i = re.lastIndex
    return m
  }

  while (ok) {
    let matched = false
    if (s[i] === '*') {
      i++
      matched = true
    } else if (matchAt(TYPE_IDENT_RE)) {
      matched = true
    }
    while (ok) {
      const ch = s[i]
      if (ch === '.' || ch === '#') {
        if (matchAt(SUB_IDENT_RE)) matched = true
        else ok = false
      } else if (ch === '[') {
        if (matchAt(ATTR_SEL_RE)) matched = true
        else ok = false
      } else if (ch === ':') {
        const pm = matchAt(PSEUDO_NAME_RE)
        if (!pm) {
          ok = false
        } else {
          const fn = pm[1]!.toLowerCase()
          if (s[i] === '(') {
            const end = scanParenEnd(s, i)
            const inner = trimCss(s.slice(i + 1, end - 1))
            i = end
            if (SELECTOR_FUNC_PSEUDOS.has(fn)) {
              const parts = splitBalancedSelectors(inner, true)
              if (
                (fn === 'has' && inHas) ||
                parts.length === 0 ||
                !parts.every((p) =>
                  isValidNonDomSelector(p, fn === 'has', inHas || fn === 'has', depth + 1),
                )
              ) {
                ok = false
              }
            } else if (NTH_FUNC_PSEUDOS.has(fn)) {
              if (!NTH_ARG_RE.test(inner)) ok = false
            } else if (LANG_DIR_PSEUDOS.has(fn)) {
              if (!LANG_DIR_ARG_RE.test(inner)) ok = false
            } else {
              ok = false
            }
          } else if (!KNOWN_PSEUDO_CLASSES.has(fn)) {
            ok = false
          }
          matched = true
        }
      } else {
        break
      }
    }
    if (!matched) {
      ok = false
    } else if (i >= len) {
      break
    } else {
      const sawSpace = Boolean(matchAt(WS_STICKY_RE))
      const comb = s[i]
      if (comb === '>' || comb === '+' || comb === '~') {
        i++
        matchAt(WS_STICKY_RE)
      } else if (!sawSpace) {
        ok = false
      }
    }
  }
  return ok
}

function isValidCssSelector(token: string): boolean {
  const doc = (
    globalThis as {
      readonly document?: {
        readonly createElement?: (tag: string) => { matches(s: string): boolean }
      }
    }
  ).document
  if (doc && typeof doc.createElement === 'function') {
    let ok = true
    try {
      doc.createElement('div').matches(token)
    } catch {
      ok = false
    }
    return ok
  }
  return isValidNonDomSelector(token)
}

export function mergeSelectors(required: string, extra?: string): string {
  const seen = new Set<string>()
  const out: string[] = []
  const add = (src: string, validate: boolean): void => {
    for (const part of splitBalancedSelectors(src)) {
      const trimmed = trimCss(part)
      if (!trimmed || seen.has(trimmed) || (validate && !isValidCssSelector(trimmed))) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  add(required, false)
  if (extra) add(extra, true)
  return out.join(', ')
}

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export function sanitizeLoneSurrogates(input: string): string {
  return input.replace(LONE_SURROGATE_RE, '\uFFFD')
}

function normalizePositive(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback
}

export interface BuiltRrwebRecordOptions {
  readonly emit: (event: RrwebEventLike, isCheckout?: boolean) => void
  readonly blockClass: string
  readonly blockSelector: string
  readonly maskTextClass: string
  readonly maskTextSelector: string
  readonly maskAllInputs: boolean
  readonly maskInputOptions: WebReplayMaskInputOptions & { readonly hidden: true }
  readonly maskInputFn: (text: string, element?: unknown) => string
  readonly maskTextFn: (text: string, element?: unknown) => string
  readonly slimDOMOptions: 'all'
  readonly recordCanvas: false
  readonly inlineImages: false
  readonly collectFonts: false
  readonly checkoutEveryNms: number
  readonly checkoutEveryNth: number
  readonly errorHandler?: (error: unknown) => void
}

export function resolveSanitizePolicy(options?: WebReplayStartOptions): SanitizePolicy {
  const maskAllInputs = options?.maskAllInputs ?? true
  const maskInputOptions: WebReplayMaskInputOptions =
    maskAllInputs === false
      ? { ...ALL_MASKED_INPUT_OPTIONS, ...options!.maskInputOptions, password: true }
      : { ...ALL_MASKED_INPUT_OPTIONS }
  return {
    maskAllInputs,
    maskInputOptions,
    maskInputFn: options?.maskInputFn ?? defaultMaskInputFn,
    maskTextFn: options?.maskTextFn ?? defaultMaskTextFn,
    blockClass: DEFAULT_BLOCK_CLASS,
    maskTextClass: DEFAULT_MASK_TEXT_CLASS,
  }
}

export function buildRrwebRecordOptions(
  userOptions: WebReplayStartOptions | undefined,
  emit: (event: RrwebEventLike, isCheckout?: boolean) => void,
  onError?: (error: unknown) => void,
): BuiltRrwebRecordOptions {
  const policy = resolveSanitizePolicy(userOptions)
  return {
    emit,
    blockClass: policy.blockClass,
    blockSelector: mergeSelectors(DEFAULT_BLOCK_SELECTOR, userOptions?.blockSelector),
    maskTextClass: policy.maskTextClass,
    maskTextSelector: mergeSelectors(
      mergeSelectors(DEFAULT_MASK_TEXT_SELECTOR, userOptions?.maskTextSelector),
      userOptions?.blockSelector,
    ),
    maskAllInputs: policy.maskAllInputs,
    maskInputOptions: { ...policy.maskInputOptions, hidden: true },
    maskInputFn: policy.maskInputFn,
    maskTextFn: policy.maskTextFn,
    slimDOMOptions: 'all',
    recordCanvas: false,
    inlineImages: false,
    collectFonts: false,
    checkoutEveryNms: normalizePositive(userOptions?.checkoutEveryNms, DEFAULT_CHECKOUT_EVERY_NMS),
    checkoutEveryNth: normalizePositive(userOptions?.checkoutEveryNth, DEFAULT_CHECKOUT_EVERY_NTH),
    ...(onError ? { errorHandler: onError } : {}),
  }
}

function hasClassToken(attrs: Readonly<Record<string, unknown>>, cls: string): boolean {
  const raw = attrs['class']
  return typeof raw === 'string' && raw.split(/\s+/).includes(cls)
}

function isBlockedElement(attrs: Readonly<Record<string, unknown>>, blockClass: string): boolean {
  return (
    hasClassToken(attrs, blockClass) ||
    Object.hasOwn(attrs, 'data-ratata-block') ||
    Object.hasOwn(attrs, 'data-sensitive')
  )
}

function isMaskedElement(attrs: Readonly<Record<string, unknown>>, maskTextClass: string): boolean {
  return hasClassToken(attrs, maskTextClass) || Object.hasOwn(attrs, 'data-ratata-mask')
}

export function shouldMaskInputType(inputType: string, policy: SanitizePolicy): boolean {
  const key = KNOWN_INPUT_TYPES.has(inputType) ? inputType : 'text'
  return (
    !EXEMPT_INPUT_TYPES.has(inputType) &&
    (inputType === 'hidden' ||
      policy.maskAllInputs ||
      (policy.maskInputOptions as Readonly<Record<string, boolean | undefined>>)[key] === true)
  )
}

export function isLiveMaskedInput(node: unknown, policy: SanitizePolicy): boolean {
  if (!node || typeof node !== 'object') return false
  const n = node as {
    readonly isConnected?: unknown
    readonly tagName?: unknown
    readonly getAttribute?: (name: string) => string | null
  }
  if (n.isConnected === false) return true
  const tag = typeof n.tagName === 'string' ? n.tagName.toLowerCase() : ''
  if (tag === 'input') {
    const rawType = typeof n.getAttribute === 'function' ? n.getAttribute('type') : null
    return shouldMaskInputType(typeof rawType === 'string' ? rawType.toLowerCase() : 'text', policy)
  }
  if (tag === 'textarea') return policy.maskInputOptions.textarea
  if (tag === 'select') return policy.maskInputOptions.select
  return false
}

function sanitizeStringsDeep(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeLoneSurrogates(value)
  if (Array.isArray(value)) return value.map(sanitizeStringsDeep)
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(src)) {
      out[sanitizeLoneSurrogates(k)] = sanitizeStringsDeep(src[k])
    }
    return out
  }
  return value
}

function stripNonLayoutAttrs(attrs: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(attrs)) {
    if (LAYOUT_ATTRS.has(k)) out[k] = sanitizeStringsDeep(attrs[k])
  }
  return out
}

function maskElementAttrs(
  attrs: Record<string, unknown>,
  policy: SanitizePolicy,
  isMaskedInput: boolean,
): void {
  const mask = isMaskedInput ? policy.maskInputFn : policy.maskTextFn
  for (const k of Object.keys(attrs)) {
    const val = attrs[k]
    if (typeof val !== 'string') continue
    const lower = k.toLowerCase()
    if (lower === 'value' || SENSITIVE_TEXT_ATTRS.has(lower) || lower.startsWith('data-')) {
      attrs[k] = sanitizeLoneSurrogates(mask(val))
    }
  }
}

function linkChild(
  state: SanitizeState,
  parentId: number | undefined,
  childId: number,
): void {
  if (parentId === undefined) return
  state.parentByChild.set(childId, parentId)
  let kids = state.childrenByParent.get(parentId)
  if (!kids) {
    kids = new Set<number>()
    state.childrenByParent.set(parentId, kids)
  }
  kids.add(childId)
}

function markNodeSubtreeBlocked(node: RrwebNodeLike, state: SanitizeState): void {
  if (typeof node.id === 'number') markSubtreeIds(node.id, state.blockedIds, state)
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      markNodeSubtreeBlocked(child, state)
    }
  }
}

function markSubtreeIds(
  rootId: number,
  target: Set<number>,
  state: SanitizeState,
  skipIds?: ReadonlySet<unknown>,
): void {
  const stack: number[] = [rootId]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (target.has(cur) || skipIds?.has(cur)) continue
    target.add(cur)
    const kids = state.childrenByParent.get(cur)
    if (kids) {
      for (const kid of kids) stack.push(kid)
    }
  }
}

const SPECIAL_NODE_KEYS = new Set(['attributes', 'childNodes', 'textContent'])

function sanitizeNode(
  node: RrwebNodeLike,
  policy: SanitizePolicy,
  state: SanitizeState,
  inheritMask: boolean,
  inheritSelectMask: boolean,
  parentId?: number,
  live?: LiveNodeMatcher,
): RrwebNodeLike {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(node)) {
    if (SPECIAL_NODE_KEYS.has(k)) continue
    out[k] = sanitizeStringsDeep(node[k])
  }

  const nodeId = typeof node.id === 'number' ? node.id : undefined
  if (nodeId !== undefined) {
    state.evictedIds.delete(nodeId)
    linkChild(state, parentId, nodeId)
  }

  if (node.type === 3) {
    const rawText = typeof node.textContent === 'string' ? sanitizeLoneSurrogates(node.textContent) : ''
    if (inheritMask || inheritSelectMask) {
      if (nodeId !== undefined) state.maskedIds.add(nodeId)
      out['textContent'] = sanitizeLoneSurrogates(policy.maskTextFn(rawText))
    } else {
      out['textContent'] = rawText
    }
    return out as RrwebNodeLike
  }

  if (node.type === 2) {
    const attrs = node.attributes ?? {}
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : ''

    if (
      isBlockedElement(attrs, policy.blockClass) ||
      (nodeId !== undefined && (state.blockedIds.has(nodeId) || live?.isBlocked(nodeId) === true))
    ) {
      markNodeSubtreeBlocked(node, state)
      out['attributes'] = stripNonLayoutAttrs(attrs)
      out['childNodes'] = []
      return out as RrwebNodeLike
    }

    const maskChildren =
      inheritMask ||
      isMaskedElement(attrs, policy.maskTextClass) ||
      (nodeId !== undefined && (state.maskedIds.has(nodeId) || live?.isMasked(nodeId) === true))
    if (maskChildren && nodeId !== undefined) state.maskedIds.add(nodeId)

    const cleanAttrs = sanitizeStringsDeep(attrs) as Record<string, unknown>
    let childTextMask = maskChildren
    let childSelectMask = inheritSelectMask
    let isMaskedInput = false

    if (tag === 'input') {
      if (nodeId !== undefined) state.inputIds.add(nodeId)
      const inputType = typeof cleanAttrs['type'] === 'string' ? cleanAttrs['type'].toLowerCase() : 'text'
      if (maskChildren || shouldMaskInputType(inputType, policy)) {
        isMaskedInput = true
        if (nodeId !== undefined) state.maskedInputIds.add(nodeId)
      } else if (
        nodeId !== undefined &&
        (state.maskedInputIds.has(nodeId) || live?.isMaskedInput?.(nodeId) === true)
      ) {
        isMaskedInput = true
      }
    } else if (tag === 'textarea') {
      const policyMasked = maskChildren || policy.maskAllInputs || policy.maskInputOptions.textarea
      if (
        policyMasked ||
        (nodeId !== undefined &&
          (state.maskedInputIds.has(nodeId) || live?.isMaskedInput?.(nodeId) === true))
      ) {
        isMaskedInput = true
        if (nodeId !== undefined) {
          if (policyMasked) state.maskedInputIds.add(nodeId)
          if (state.maskedInputIds.has(nodeId)) state.maskedIds.add(nodeId)
        }
        childTextMask = true
      }
    } else if (tag === 'select') {
      const policyMasked = maskChildren || policy.maskAllInputs || policy.maskInputOptions.select
      if (
        policyMasked ||
        (nodeId !== undefined &&
          (state.maskedInputIds.has(nodeId) || live?.isMaskedInput?.(nodeId) === true))
      ) {
        isMaskedInput = true
        if (nodeId !== undefined) {
          if (policyMasked) state.maskedInputIds.add(nodeId)
          if (state.maskedInputIds.has(nodeId)) state.maskedSelectIds.add(nodeId)
        }
        childSelectMask = true
      }
    } else if (tag === 'optgroup' && inheritSelectMask) {
      isMaskedInput = true
      if (nodeId !== undefined) {
        state.maskedInputIds.add(nodeId)
        state.maskedSelectIds.add(nodeId)
      }
    } else if (tag === 'option' && (inheritSelectMask || maskChildren)) {
      isMaskedInput = true
      if (nodeId !== undefined) {
        state.maskedInputIds.add(nodeId)
        state.maskedIds.add(nodeId)
      }
      delete cleanAttrs['selected']
      childTextMask = true
    }

    if (maskChildren || isMaskedInput) {
      maskElementAttrs(cleanAttrs, policy, isMaskedInput)
    }

    out['attributes'] = cleanAttrs
    if (Array.isArray(node.childNodes)) {
      out['childNodes'] = node.childNodes.map((child) =>
        sanitizeNode(child, policy, state, childTextMask, childSelectMask, nodeId, live),
      )
    }
    return out as RrwebNodeLike
  }

  if (node.attributes !== undefined) out['attributes'] = sanitizeStringsDeep(node.attributes)
  if (typeof node.textContent === 'string') out['textContent'] = sanitizeLoneSurrogates(node.textContent)
  if (Array.isArray(node.childNodes)) {
    out['childNodes'] = node.childNodes.map((child) =>
      sanitizeNode(child, policy, state, inheritMask, inheritSelectMask, nodeId, live),
    )
  }
  return out as RrwebNodeLike
}

function isLiveMatched(
  id: number,
  state: SanitizeState,
  live: LiveNodeMatcher | undefined,
  blocked: boolean,
): boolean {
  let hit = false
  if (live && id >= 0) {
    const match = (n: number): boolean => (blocked ? live.isBlocked(n) : live.isMasked(n))
    if (match(id)) {
      hit = true
    } else {
      const target = blocked ? state.blockedIds : state.maskedIds
      let cur = state.parentByChild.get(id)
      const seen = new Set<number>([id])
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur)
        if (target.has(cur) || match(cur)) {
          markSubtreeIds(cur, target, state)
          hit = true
          break
        }
        cur = state.parentByChild.get(cur)
      }
    }
  }
  return hit
}

const isLiveBlocked = (id: number, state: SanitizeState, live?: LiveNodeMatcher): boolean =>
  isLiveMatched(id, state, live, true)

const isLiveMasked = (id: number, state: SanitizeState, live?: LiveNodeMatcher): boolean =>
  isLiveMatched(id, state, live, false)

function isInRemovedSubtree(
  id: number,
  state: SanitizeState,
  removedIds: ReadonlySet<unknown>,
  addedIds: ReadonlySet<unknown>,
): boolean {
  let hit = false
  let cur: number | undefined = id
  const seen = new Set<number>()
  while (cur !== undefined && !seen.has(cur) && !addedIds.has(cur)) {
    if (removedIds.has(cur)) hit = true
    seen.add(cur)
    cur = state.parentByChild.get(cur)
  }
  return hit
}

function sanitizeMutationData(
  data: Record<string, unknown>,
  policy: SanitizePolicy,
  state: SanitizeState,
  live?: LiveNodeMatcher,
): Record<string, unknown> {
  const out = sanitizeStringsDeep(data) as Record<string, unknown>
  const removedPairs: Array<readonly [unknown, unknown]> = []
  const removedIds = new Set<number>()

  if (Array.isArray(data['removes'])) {
    for (const rawRem of data['removes']) {
      if (rawRem === null || typeof rawRem !== 'object') continue
      const rem = rawRem as { readonly parentId?: unknown; readonly id?: unknown }
      removedPairs.push([rem.parentId, rem.id])
      if (typeof rem.id === 'number' && rem.id >= 0) removedIds.add(rem.id)
    }
  }

  const addedIds = new Set<unknown>()
  const validAdds: Array<{
    readonly add: { readonly parentId?: unknown; readonly node?: RrwebNodeLike }
    readonly parentId: number
  }> = []
  if (Array.isArray(data['adds'])) {
    for (const rawAdd of data['adds']) {
      if (rawAdd === null || typeof rawAdd !== 'object') continue
      const add = rawAdd as { readonly parentId?: unknown; readonly node?: RrwebNodeLike }
      const parentId = typeof add.parentId === 'number' ? add.parentId : -1
      if (
        isLiveBlocked(parentId, state, live) ||
        state.evictedIds.has(parentId) ||
        isInRemovedSubtree(parentId, state, removedIds, addedIds)
      ) {
        markSubtreeIds(parentId, state.blockedIds, state)
        if (add.node && typeof add.node === 'object') markNodeSubtreeBlocked(add.node, state)
        continue
      }
      const node = add.node
      if (node && typeof node === 'object') {
        addedIds.add(node.id)
        state.evictedIds.delete(node.id as number)
      }
      validAdds.push({ add, parentId })
    }
  }

  for (const remId of removedIds) {
    markSubtreeIds(remId, state.evictedIds, state, addedIds)
  }
  for (const [parentId, childId] of removedPairs) {
    state.childrenByParent.get(parentId as number)?.delete(childId as number)
  }

  const attrItems = Array.isArray(out['attributes'])
    ? (out['attributes'] as Array<Record<string, unknown>>)
    : null
  if (attrItems) {
    for (const item of attrItems) {
      const id = typeof item['id'] === 'number' ? item['id'] : -1
      const rawAttrs = item['attributes']
      if (id < 0 || rawAttrs === null || typeof rawAttrs !== 'object') continue
      const attrs = rawAttrs as Record<string, unknown>
      if (isBlockedElement(attrs, policy.blockClass) || isLiveBlocked(id, state, live)) {
        markSubtreeIds(id, state.blockedIds, state)
      } else if (isMaskedElement(attrs, policy.maskTextClass) || isLiveMasked(id, state, live)) {
        markSubtreeIds(id, state.maskedIds, state)
      }
    }
  }

  if (Array.isArray(data['adds'])) {
    const cleanAdds: unknown[] = []
    for (const { add, parentId } of validAdds) {
      if (state.blockedIds.has(parentId)) {
        if (add.node && typeof add.node === 'object') markNodeSubtreeBlocked(add.node, state)
        continue
      }
      const parentMasked = state.maskedIds.has(parentId) || isLiveMasked(parentId, state, live)
      if (parentMasked) state.maskedIds.add(parentId)
      const cleanAdd = sanitizeStringsDeep(add) as Record<string, unknown>
      if (add.node && typeof add.node === 'object') {
        cleanAdd['node'] = sanitizeNode(
          add.node,
          policy,
          state,
          parentMasked,
          state.maskedSelectIds.has(parentId),
          parentId >= 0 ? parentId : undefined,
          live,
        )
      }
      cleanAdds.push(cleanAdd)
    }
    out['adds'] = cleanAdds
  }

  if (attrItems) {
    out['attributes'] = attrItems.map((item) => {
      const id = typeof item['id'] === 'number' ? item['id'] : -1
      const rawAttrs = item['attributes']
      if (rawAttrs === null || typeof rawAttrs !== 'object') return item
      const attrs = { ...(rawAttrs as Record<string, unknown>) }
      if (
        state.blockedIds.has(id) ||
        isBlockedElement(attrs, policy.blockClass) ||
        state.evictedIds.has(id)
      ) {
        if (id >= 0) markSubtreeIds(id, state.blockedIds, state)
        return { ...item, attributes: stripNonLayoutAttrs(attrs) }
      }
      if (id >= 0 && Object.hasOwn(attrs, 'type')) {
        if (state.inputIds.has(id)) {
          const t = typeof attrs['type'] === 'string' ? attrs['type'].toLowerCase() : 'text'
          if (shouldMaskInputType(t, policy)) state.maskedInputIds.add(id)
        } else if (typeof attrs['type'] === 'string') {
          const t = attrs['type'].toLowerCase()
          if ((t === 'hidden' || KNOWN_INPUT_TYPES.has(t)) && shouldMaskInputType(t, policy)) {
            state.maskedInputIds.add(id)
          }
        }
      }
      const isMaskedSubtree = state.maskedIds.has(id)
      const isMaskedInput =
        state.maskedInputIds.has(id) ||
        (state.inputIds.has(id) && live?.isMaskedInput?.(id) === true)
      if (isMaskedSubtree || isMaskedInput) {
        maskElementAttrs(attrs, policy, isMaskedInput)
        if (isMaskedInput) delete attrs['selected']
      } else if (policy.maskAllInputs && typeof attrs['value'] === 'string') {
        attrs['value'] = sanitizeLoneSurrogates(policy.maskInputFn(attrs['value']))
      }
      return { ...item, attributes: attrs }
    })
  }

  if (Array.isArray(out['texts'])) {
    out['texts'] = (out['texts'] as Array<Record<string, unknown>>).map((item) => {
      const id = typeof item['id'] === 'number' ? item['id'] : -1
      const val = typeof item['value'] === 'string' ? item['value'] : null
      if (state.blockedIds.has(id) || isLiveBlocked(id, state, live) || state.evictedIds.has(id)) {
        state.blockedIds.add(id)
        return { ...item, value: '' }
      }
      if (val !== null && (state.maskedIds.has(id) || isLiveMasked(id, state, live))) {
        state.maskedIds.add(id)
        return { ...item, value: sanitizeLoneSurrogates(policy.maskTextFn(val)) }
      }
      return item
    })
  }

  for (const [parentId, childId] of removedPairs) {
    if (state.parentByChild.get(childId as number) === parentId) {
      state.parentByChild.delete(childId as number)
    }
  }

  return out
}

export function sanitizeRrwebEvent<T extends RrwebEventLike>(
  event: T,
  policy: SanitizePolicy = resolveSanitizePolicy(),
  state: SanitizeState = createSanitizeState(),
  live?: LiveNodeMatcher,
): T {
  const data = event.data
  if (event.type === 2 && data !== null && typeof data === 'object') {
    const snap = data as { readonly node?: RrwebNodeLike; readonly [k: string]: unknown }
    if (snap.node && typeof snap.node === 'object') {
      const cleanData = sanitizeStringsDeep(snap) as Record<string, unknown>
      cleanData['node'] = sanitizeNode(snap.node, policy, state, false, false, undefined, live)
      return { ...event, data: cleanData }
    }
  }

  if (event.type === 3 && data !== null && typeof data === 'object') {
    const inc = data as Record<string, unknown>
    if (inc['source'] === 0) {
      return { ...event, data: sanitizeMutationData(inc, policy, state, live) }
    }
    if (inc['source'] === 5) {
      const cleanInc = sanitizeStringsDeep(inc) as Record<string, unknown>
      const id = typeof cleanInc['id'] === 'number' ? cleanInc['id'] : -1
      if (
        typeof cleanInc['text'] === 'string' &&
        (!(id >= 0) ||
          policy.maskAllInputs ||
          state.blockedIds.has(id) ||
          state.maskedInputIds.has(id) ||
          state.maskedIds.has(id) ||
          isLiveBlocked(id, state, live) ||
          isLiveMasked(id, state, live) ||
          state.evictedIds.has(id) ||
          live?.isMaskedInput?.(id) === true)
      ) {
        cleanInc['text'] = sanitizeLoneSurrogates(policy.maskInputFn(cleanInc['text']))
      }
      return { ...event, data: cleanInc }
    }
  }

  return sanitizeStringsDeep(event) as T
}

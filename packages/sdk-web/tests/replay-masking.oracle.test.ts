import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  ALL_MASKED_INPUT_OPTIONS,
  buildRrwebRecordOptions,
  createSanitizeState,
  DEFAULT_BLOCK_CLASS,
  DEFAULT_BLOCK_SELECTOR,
  DEFAULT_CHECKOUT_EVERY_NMS,
  DEFAULT_CHECKOUT_EVERY_NTH,
  DEFAULT_MASK_TEXT_CLASS,
  DEFAULT_MASK_TEXT_SELECTOR,
  defaultMaskInputFn,
  defaultMaskTextFn,
  isLiveMaskedInput,
  MASKED_PLACEHOLDER,
  mergeSelectors,
  resolveSanitizePolicy,
  sanitizeLoneSurrogates,
  sanitizeRrwebEvent,
  shouldMaskInputType,
  type RrwebNodeLike,
} from '../src/replay/masking.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

interface MaskingHistory {
  readonly userOverridePasswordFalse: boolean
  readonly customBlockSelector: string | undefined
  readonly customMaskTextSelector: string | undefined
  readonly passwordInput: string
  readonly emailInput: string
  readonly textContent: string
  readonly incrementalInputText: string
  readonly hasBlockedNode: boolean
  readonly hasMaskedNode: boolean
}

const secretArb = fc.constantFrom(
  'hunter2-secret',
  'alice@example.com',
  '4111-1111-1111-1111',
  'ssn-999-00-1234',
)

const maskingHistoryArb: fc.Arbitrary<MaskingHistory> = fc.record({
  userOverridePasswordFalse: fc.boolean(),
  customBlockSelector: fc.constantFrom(undefined, '.my-secret-panel', '[data-pci]'),
  customMaskTextSelector: fc.constantFrom(undefined, '.pii-field', '[data-private]'),
  passwordInput: secretArb,
  emailInput: secretArb,
  textContent: secretArb,
  incrementalInputText: secretArb,
  hasBlockedNode: fc.boolean(),
  hasMaskedNode: fc.boolean(),
})

function containsPlaintext(obj: unknown, needle: string): boolean {
  if (!needle) return false
  return JSON.stringify(obj).includes(needle)
}

oracleProperty({
  id: 'replay-masking-privacy-by-default',
  owns: ['src/replay/masking.ts'],
  law: {
    statement:
      'Replay privacy masking always forces maskInputOptions.password=true, defaults all 16 input types to masked (while exempting radio/checkbox/submit/button/reset/image), enforces slimDOM/canvas/image/font defaults and checkout bounds, merges default block/mask selectors with user selectors, preserves valid UTF-16 surrogate pairs while replacing lone surrogates with U+FFFD across keys and values, strips blocked subtrees/non-layout attributes, masks textarea/select/option/input/text nodes and subsequent incremental adds/texts/attributes/input mutations, and leaks zero plaintext.',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/replay/masking.ts',
    limits: 'Verified across full snapshots, incremental DOM/text/attribute/input mutations, and custom masking policies.',
  },
  histories: {
    arbitrary: maskingHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'password-forced-masked',
      'all-16-inputs-masked-by-default',
      'custom-selectors-merged',
      'blocked-node-stripped',
      'masked-node-redacted',
      'incremental-input-redacted',
      'non-snapshot-cloned-clean',
    ],
    constructed: [
      {
        name: 'caller-tries-unmasking-password-and-custom-selectors',
        enters: [
          'password-forced-masked',
          'all-16-inputs-masked-by-default',
          'custom-selectors-merged',
          'blocked-node-stripped',
          'masked-node-redacted',
          'incremental-input-redacted',
          'non-snapshot-cloned-clean',
        ],
        build: () => ({
          userOverridePasswordFalse: true,
          customBlockSelector: '.my-secret-panel',
          customMaskTextSelector: '.pii-field',
          passwordInput: 'hunter2-secret',
          emailInput: 'alice@example.com',
          textContent: 'ssn-999-00-1234',
          incrementalInputText: '4111-1111-1111-1111',
          hasBlockedNode: true,
          hasMaskedNode: true,
        }),
      },
      {
        name: 'defaults-only-full-mask',
        enters: [
          'all-16-inputs-masked-by-default',
          'masked-node-redacted',
          'incremental-input-redacted',
          'non-snapshot-cloned-clean',
        ],
        build: () => ({
          userOverridePasswordFalse: false,
          customBlockSelector: undefined,
          customMaskTextSelector: undefined,
          passwordInput: 'hunter2-secret',
          emailInput: 'alice@example.com',
          textContent: 'ssn-999-00-1234',
          incrementalInputText: '4111-1111-1111-1111',
          hasBlockedNode: false,
          hasMaskedNode: true,
        }),
      },
    ],
  },
  model: (h) => ({
    passwordMasked: true,
    allDefaultsTrue: true,
    placeholderOk: true,
    surrogateClean: true,
    includesDefaultBlock: true,
    includesDefaultMaskText: true,
    includesCustomBlock: Boolean(h.customBlockSelector),
    includesCustomMaskText: Boolean(h.customMaskTextSelector),
    zeroPlaintextLeak: true,
    exhaustiveEdgesOk: true,
  }),
  driver: (h, observe) => {
    try {
      const opts = {
        maskInputOptions: h.userOverridePasswordFalse ? { password: false, text: true } : undefined,
        blockSelector: h.customBlockSelector,
        maskTextSelector: h.customMaskTextSelector,
      }
      const emitSpy = () => {}
      const errSpy = () => {}
      const cfg = buildRrwebRecordOptions(opts, emitSpy, errSpy)
      const policy = resolveSanitizePolicy(opts)
      const state = createSanitizeState()

      if (h.userOverridePasswordFalse && cfg.maskInputOptions.password === true) {
        observe('reach', 'password-forced-masked')
      }
      const all16True = Object.values(ALL_MASKED_INPUT_OPTIONS).every((v) => v === true)
      if (all16True && Object.keys(ALL_MASKED_INPUT_OPTIONS).length === 16) {
        observe('reach', 'all-16-inputs-masked-by-default')
      }
      if (h.customBlockSelector && cfg.blockSelector.includes(h.customBlockSelector)) {
        observe('reach', 'custom-selectors-merged')
      }

      const fullSnapshot = {
        type: 2,
        timestamp: 1000,
        data: {
          node: {
            id: 1,
            type: 0,
            childNodes: [
              {
                id: 2,
                type: 2,
                tagName: 'input',
                attributes: { type: 'password', value: h.passwordInput },
                childNodes: [],
              },
              {
                id: 3,
                type: 2,
                tagName: 'input',
                attributes: { type: 'email', value: h.emailInput },
                childNodes: [],
              },
              ...(h.hasBlockedNode
                ? [
                    {
                      id: 4,
                      type: 2,
                      tagName: 'div',
                      attributes: { class: 'ratata-block', 'data-secret': h.textContent },
                      childNodes: [{ id: 5, type: 3, textContent: h.textContent }],
                    },
                  ]
                : []),
              ...(h.hasMaskedNode
                ? [
                    {
                      id: 6,
                      type: 2,
                      tagName: 'span',
                      attributes: { 'data-ratata-mask': 'true' },
                      childNodes: [{ id: 7, type: 3, textContent: h.textContent }],
                    },
                  ]
                : []),
            ],
          },
        },
      }

      const incInput = {
        type: 3,
        timestamp: 1050,
        data: { source: 5, id: 2, text: h.incrementalInputText, isChecked: false },
      }
      const metaEvent = { type: 4, timestamp: 990, data: { href: 'https://app.test', width: 1280, height: 720 } }

      const cleanFull = sanitizeRrwebEvent(fullSnapshot, policy, state)
      const cleanInc = sanitizeRrwebEvent(incInput, policy, state)
      const cleanMeta = sanitizeRrwebEvent(metaEvent, policy, state)

      if (h.hasBlockedNode && !containsPlaintext(cleanFull, h.textContent)) {
        observe('reach', 'blocked-node-stripped')
      }
      if (h.hasMaskedNode && !containsPlaintext(cleanFull, h.textContent)) {
        observe('reach', 'masked-node-redacted')
      }
      if (!containsPlaintext(cleanInc, h.incrementalInputText)) {
        observe('reach', 'incremental-input-redacted')
      }
      if ((cleanMeta as { type: number }).type === 4) {
        observe('reach', 'non-snapshot-cloned-clean')
      }

      const maskedPw = defaultMaskInputFn(h.passwordInput)
      // Surrogate boundary tests: clean string, valid pair (U+D83D U+DE00), boundaries 0xD7FF/0xD800/0xDBFF/0xDC00/0xDFFF/0xE000, lone high at end, lone high before non-low, lone low
      const surrogateFixed =
        sanitizeLoneSurrogates('plain') === 'plain' &&
        sanitizeLoneSurrogates('ok\uD800end\uDC00') === 'ok\uFFFDend\uFFFD' &&
        sanitizeLoneSurrogates('a\uD83D\uDE00b') === 'a\uD83D\uDE00b' &&
        sanitizeLoneSurrogates('end\uD800') === 'end\uFFFD' &&
        sanitizeLoneSurrogates('\uDBFF\uDC00') === '\uDBFF\uDC00' &&
        sanitizeLoneSurrogates('\uDBFF\uDFFF') === '\uDBFF\uDFFF' &&
        sanitizeLoneSurrogates('\uDBFF\uE000') === '\uFFFD\uE000' &&
        sanitizeLoneSurrogates('\uD7FF\uE000') === '\uD7FF\uE000' &&
        sanitizeLoneSurrogates('\uD800\uD800') === '\uFFFD\uFFFD' &&
        sanitizeLoneSurrogates('\uDC00\uDFFF') === '\uFFFD\uFFFD'

      const zeroPlaintextLeak =
        !containsPlaintext(cleanFull, h.passwordInput) &&
        !containsPlaintext(cleanFull, h.emailInput) &&
        !(h.hasBlockedNode && containsPlaintext(cleanFull, h.textContent)) &&
        !(h.hasMaskedNode && containsPlaintext(cleanFull, h.textContent)) &&
        !containsPlaintext(cleanInc, h.incrementalInputText)

      const customBlockInMaskTextOk =
        !h.customBlockSelector || cfg.maskTextSelector.includes(h.customBlockSelector)

      const runExhaustiveEdges =
        h.userOverridePasswordFalse && h.hasBlockedNode && h.hasMaskedNode
      let failedEdges: string[] = customBlockInMaskTextOk ? [] : ['customBlockInMaskTextOk']

      if (runExhaustiveEdges) {
      // --- Exhaustive edge tests covering EVERY branch of src/replay/masking.ts ---
      // 0. Pin ALL exported constants against independent spec literals (no tautology!)
      const constantsPinnedOk =
        MASKED_PLACEHOLDER === '***' &&
        DEFAULT_BLOCK_CLASS === 'ratata-block' &&
        DEFAULT_MASK_TEXT_CLASS === 'ratata-mask' &&
        DEFAULT_BLOCK_SELECTOR === '.ratata-block, [data-ratata-block], [data-sensitive]' &&
        DEFAULT_MASK_TEXT_SELECTOR ===
          '.ratata-mask, [data-ratata-mask], .ratata-block, [data-ratata-block], [data-sensitive]' &&
        DEFAULT_CHECKOUT_EVERY_NMS === 300_000 &&
        DEFAULT_CHECKOUT_EVERY_NTH === 500

      // 1. Default helper functions & quote/bracket/paren/escape-aware mergeSelectors
      const helpersOk =
        constantsPinnedOk &&
        defaultMaskInputFn('') === '' &&
        defaultMaskInputFn('x') === '***' &&
        defaultMaskTextFn('   \n\t ') === '   \n\t ' &&
        defaultMaskTextFn(' hi ') === '***' &&
        mergeSelectors('.a, .b', ' , .b , .c , .c ') === '.a, .b, .c' &&
        mergeSelectors('.a') === '.a' &&
        mergeSelectors('.req', '[data-role="x],y"], .req') === '.req, [data-role="x],y"]' &&
        mergeSelectors('.req', "[data-role='a],b'], .req") === ".req, [data-role='a],b']" &&
        mergeSelectors('.req', '[data-x="a\\",b"], .req') === '.req, [data-x="a\\",b"]' &&
        mergeSelectors('.req', '.a\\.b\\,c, .req') === '.req, .a\\.b\\,c' &&
        mergeSelectors('.req', ':is(.x,.y), .req') === '.req, :is(.x,.y)' &&
        (() => {
          const g = globalThis as { document?: unknown }
          const prevDoc = g.document
          try {
            // Non-DOM mode (globalThis.document undefined)
            g.document = undefined
            const w4ValidNonDom = [
              'div:not([data-x="1"])',
              ':not([disabled])',
              ':has([data-secret])',
              ':is([data-a])',
              '[data-a]>[data-b]',
              '[data-a]>div',
              'div>[data-b]',
              'div+[data-b]',
              '[data-a]~[data-b]',
              '[data-x="a]b=c"]',
              '.foo\\,bar',
              ':is(.sec-a, .sec-b)',
              'a:hover:not(.b)',
              'div:hover[data-x="1"]',
              'div:not(:is(.a, .b))',
              'div:NOT(.a)',
              'div:HOVER',
              '.\\31 23',
              '.hover\\:bg',
              'div:where(.a, .b)',
              'div:has(> .secret)',
              'li:nth-child( 2n+1 )',
              'li:nth-last-child(odd)',
              'li:nth-of-type(even)',
              'li:nth-last-of-type(-n+3)',
              'p:lang( en-US )',
              'div:dir(rtl)',
              'div > :not(.a)',
              '*',
              '*.a',
              '#id1',
              '.-a',
              '.--a',
              '#--a',
              'div:has(+ .a)',
              'div:has(~ .a)',
              'div:has(> .a, + .b, ~ .c)',
              'div:not(:has(.a))',
              'div:has(:not(.a))',
              'div:is(.foo\\:bar).ok',
              'div:is(.foo\\)bar).ok',
              'div:is([data-x="a)b"]).ok',
              "div:is([data-x='a)b']).ok",
              'div:is([data-x="a\\"b)c"]).ok',
              'div:not(:is(.a, .b)).ok',
              'div:is( .a , .b )',
              'div > span',
              'div\t\n\f\r span',
              '[data-a=foo i]',
              '[data-a="b"i]',
              '[data-\\31 \\2f foo=\\61 bar]',
              '[data-\\61 =\\62 ]',
              '[data-\\000061x=foo]',
              '#foo\\:bar',
              '.\\000061x',
              'div:not(.a, .b\\\\ )',
              'div:not(.a, .\\31 )',
              'div:not( \t\r\n\f.a\f\n\r\t )',
              'li:nth-child(2n + 1)',
              'li:nth-child( 2n\t-\f1 )',
              'li:nth-child( odd )',
              ':not('.repeat(16) + '.a' + ')'.repeat(16),
            ]
            const w4StandardPseudos = [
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
            ]
            const w4InvalidNonDom = [
              '.',
              '#',
              '.123',
              '#123',
              '.-123',
              '#-123',
              '-123',
              '-1',
              '--a',
              ':not(-1)',
              'div.',
              'div#',
              'div(foo)',
              'div%foo',
              'div&foo',
              'div:bogus',
              'div:not(.)',
              'div:not',
              'div:hover(.a)',
              ':not()',
              ':has()',
              'div:not()',
              '123invalid',
              'div:',
              ':::',
              'div::before',
              'div::bogus',
              'div::a',
              '::unknown',
              ':not(::bogus)',
              ':has(::bogus)',
              'div /deep/ span',
              'div[attr=]',
              'a[x="1" y="2"]',
              'div"stray"',
              'div >>> ???',
              'div::not(.a)',
              'div:bogus(.a)',
              'div:bogus(en)',
              'div:bogus(2n+1)',
              'div:not(.):nth-child(2n+1)',
              'div:not(> .secret)',
              'div:is(.a,  )',
              'div:nth-child(bogus)',
              'div:nth-child()',
              'div:lang(123)',
              'div:dir(123)',
              'div:lang(a)',
              'div:dir(a)',
              'div::123',
              'div.[data-a]',
              'div.:not(.a)',
              'div:not(:bogus)',
              'div:not(.a)(foo)',
              'div\0span',
              'div\x01span',
              'div\x08span',
              'div\x0bspan',
              'div\x0espan',
              'div\x1fspan',
              'div\x7fspan',
              'div\x80span',
              'div\x9fspan',
              '[data-a="x\0y"]',
              '[data-a="x\x01y"]',
              '[data-a="x\x7fy"]',
              'div\\,',
              '.foo\\,',
              ':is([a)]',
              'div:is([a):not(])',
              ':has(:has(.a))',
              ':has(:not(:has(.a)))',
              'div:has(>)',
              'div:has(>> .a)',
              'div*',
              '**',
              '*div',
              '.a*',
              '#a*',
              'div:not(.a)span',
              'div[data-a]span',
              '[data-a]div',
              '[data-a=123]',
              '[data-a=-1]',
              '[data-a="b" s]',
              '[data-a="b" I]',
              '[data-a="b" S]',
              'div >',
              '> div',
              'div:is(.ok, [a):is(.ok2, ])',
              'div:is(.ok, [a):not(], .ok2)',
              'div:where(.ok, [a):has(], .ok2)',
              'div:is(.ok, [a):not(.ok2, ])',
              'div:is(.ok, a[x):where(.ok2, ])',
              'div:not(.a, 123!!!\\ )',
              'div:has(.a, ::bogus\\ )',
              'div:not(.a, @#$%^&*\\ )',
              'div:not(.a, -123\\ )',
              'div:not(.a, >\\ )',
              'div:not(.a, bogus\\\t)',
              'div:not(.a, bogus\\\n)',
              'div:not(.a, bogus\\\r)',
              'div:not(.a, bogus\\\f)',
              'div:not(.a, .b\\ )',
              'div:is(.a, )',
              'div:is(, .a)',
              'div:not(.a,, .b)',
              '[' + '\\a'.repeat(30) + '!]',
              '[' + '\\aa'.repeat(30) + '!]',
              '[a=' + '\\aa'.repeat(30) + '!]',
              '[' + '\\1234567'.repeat(30) + '!]',
              '[' + '\\a '.repeat(30) + '!]',
              'div:not(*\ufeff)',
              'div:not(\ufeff*)',
              'div:not(*\u00a0)',
              'div:not(\u00a0*)',
              'div:not(*\u3000)',
              'div:not(*\u1680)',
              'div:not(*\u2000)',
              'div:not(.a, *\u00a0)',
              'div:not(\u00a0.a)',
              'div:not(\ufeff.a)',
              'div:not(\u2028.a)',
              'div:not(\u2029.a)',
              'div:not(\u3000.a)',
              'div:nth-child(2n\u00a0+\u00a01)',
              'div:nth-child(2n+\u00a01)',
              'div:nth-child(\u00a0odd\u00a0)',
              'div:lang(\u00a0en\u00a0)',
              'div:dir(\u00a0ltr\u00a0)',
              '\u00a0.a',
              '\ufeff.a',
              'div:not(.a)\u00a0',
              '.a\u2028',
              '.a\u2029',
              '[data-x="a\u2028b"]',
              '[data-x="a\u2029b"]',
              ':not('.repeat(17) + '.a' + ')'.repeat(17),
            ]
            const nonDomOk =
              mergeSelectors('.req', '[a, .ok, .z]') === '.req' &&
              mergeSelectors('.req', '[data-x="a]b=c"], .req') === '.req, [data-x="a]b=c"]' &&
              mergeSelectors('.req', '[data-foo="bar" i], .foo\\,bar, :is(.sec-a, .sec-b)') ===
                '.req, [data-foo="bar" i], .foo\\,bar, :is(.sec-a, .sec-b)' &&
              mergeSelectors(
                '.req',
                ':not(), :has(), div:not(), 123invalid, div:, :::, div /deep/ span, div[attr=], a[x="1" y="2"], div"stray", div >>> ???',
              ) === '.req' &&
              w4ValidNonDom.every((s) => mergeSelectors('.req', s) === `.req, ${s}`) &&
              w4StandardPseudos.every((p) => mergeSelectors('.req', `div:${p}`) === `.req, div:${p}`) &&
              w4InvalidNonDom.every((s) => mergeSelectors('.req', s) === '.req') &&
              mergeSelectors('.req', '.a), .req') === '.req' &&
              mergeSelectors('.req', '.only-bad)') === '.req' &&
              mergeSelectors('.req', 'div"unclosed') === '.req' &&
              mergeSelectors('.req', '.b], .req') === '.req' &&
              mergeSelectors('.b], .req') === '.req' &&
              mergeSelectors('.ok, [data-open') === '.ok' &&
              mergeSelectors('div"unclosed') === '' &&
              mergeSelectors('.a)(') === '' &&
              mergeSelectors('.req?', '.ok') === '.req?, .ok' &&
              mergeSelectors('.req', '[data-unclosed="a,b') === '.req' &&
              mergeSelectors('.req', '.valid, [data-unclosed="a,b') === '.req, .valid' &&
              mergeSelectors('.req', '.bad\\') === '.req' &&
              mergeSelectors('.req', '.ok, [data-open') === '.req, .ok' &&
              mergeSelectors('.req', '.ok, :is(.a') === '.req, .ok' &&
              mergeSelectors('.req', ' \t\r\n\f.ws-trim-ok\f\n\r\t ') === '.req, .ws-trim-ok' &&
              mergeSelectors('.req', 'bad..cls, div > > span, .good[data-q="?"], bad?sel') ===
                '.req, .good[data-q="?"]'

            // Partial document without createElement falls back to non-DOM mode
            g.document = {}
            const partialDocOk =
              mergeSelectors('.req', '[data-x="a]b=c"], :not()') === '.req, [data-x="a]b=c"]'

            // DOM mode uses doc.createElement('div').matches(token)
            let createdTag = ''
            g.document = {
              createElement: (tag: string) => {
                createdTag = tag
                return {
                  matches: (sel: string) => {
                    if (
                      sel.includes('dom-bad') ||
                      sel === ':not()' ||
                      sel === ':has()' ||
                      sel === 'div:not()'
                    ) {
                      throw new SyntaxError('bad')
                    }
                    return false
                  },
                }
              },
            }
            const domOk =
              mergeSelectors(
                '.req',
                '.dom-ok, .dom-bad, :not(), :has(), div:not(), [data-role="x,y"], .foo\\,bar, [data-x="a]b=c"], :is(.sec-a, .sec-b)',
              ) === '.req, .dom-ok, [data-role="x,y"], .foo\\,bar, [data-x="a]b=c"], :is(.sec-a, .sec-b)' &&
              createdTag === 'div'
            return nonDomOk && partialDocOk && domOk
          } finally {
            g.document = prevDoc
          }
        })()

      // 2. buildRrwebRecordOptions & resolveSanitizePolicy (all fields, maskAllInputs=false, normalizePositive boundaries, onError present & absent, custom blockSelector merged into maskTextSelector)
      const defCfg = buildRrwebRecordOptions(undefined, emitSpy)
      const customIn = (t: string) => `[IN:${t.length}]`
      const customTxt = (t: string) => `[TXT:${t.length}]`
      const customCfg = buildRrwebRecordOptions(
        {
          maskAllInputs: false,
          maskInputOptions: { password: false, text: false, email: true, textarea: false, select: false },
          maskInputFn: customIn,
          maskTextFn: customTxt,
          checkoutEveryNms: 1,
          checkoutEveryNth: 0,
        },
        emitSpy,
      )
      const infCfg = buildRrwebRecordOptions({ checkoutEveryNms: Number.POSITIVE_INFINITY, checkoutEveryNth: -5 }, emitSpy)
      const cfgOk =
        cfg.emit === emitSpy &&
        cfg.errorHandler === errSpy &&
        !('errorHandler' in defCfg) &&
        defCfg.blockClass === 'ratata-block' &&
        defCfg.maskTextClass === 'ratata-mask' &&
        defCfg.blockSelector === '.ratata-block, [data-ratata-block], [data-sensitive]' &&
        defCfg.maskTextSelector ===
          '.ratata-mask, [data-ratata-mask], .ratata-block, [data-ratata-block], [data-sensitive]' &&
        (!h.customBlockSelector || cfg.maskTextSelector.includes(h.customBlockSelector)) &&
        defCfg.maskAllInputs === true &&
        defCfg.slimDOMOptions === 'all' &&
        defCfg.recordCanvas === false &&
        defCfg.inlineImages === false &&
        defCfg.collectFonts === false &&
        defCfg.checkoutEveryNms === 300_000 &&
        defCfg.checkoutEveryNth === 500 &&
        customCfg.maskAllInputs === false &&
        defCfg.maskInputOptions.hidden === true &&
        customCfg.maskInputOptions.hidden === true &&
        customCfg.maskInputOptions.password === true &&
        customCfg.maskInputOptions.text === false &&
        customCfg.maskInputOptions.email === true &&
        customCfg.maskInputFn === customIn &&
        customCfg.maskTextFn === customTxt &&
        customCfg.checkoutEveryNms === 1 &&
        customCfg.checkoutEveryNth === 500 &&
        infCfg.checkoutEveryNms === 300_000 &&
        infCfg.checkoutEveryNth === 500

      // 3. FullSnapshot node coverage with maskAllInputs=true (including optgroup, id-less elements, nested blocked descendants, non-string values, extraProp surrogate sanitization, and type:1 doctype)
      const stAll = createSanitizeState()
      const polAll = resolveSanitizePolicy()
      const richSnap = {
        type: 2,
        timestamp: 2_000,
        data: {
          extraKey: ['arr\uD800', { ['k\uD800']: 'v\uDC00' }],
          node: {
            id: 1,
            type: 0,
            attributes: { meta: 'm\uD800' },
            textContent: 'doc\uD800',
            childNodes: [
              { id: 10, type: 2, tagName: 'INPUT', extraProp: 'x\uD800', attributes: { type: 'checkbox', value: 'chk_val' } },
              { id: 11, type: 2, tagName: 'input', attributes: { value: 'def_text_val', placeholder: 'ph_sec', 'data-testid': 'keep-tid' } },
              { id: 12, type: 2, tagName: 'input', attributes: { type: 'custom-unknown', value: 'custom_sec' } },
              {
                id: 13,
                type: 2,
                tagName: 'textarea',
                attributes: { value: 'ta_attr' },
                childNodes: [{ id: 14, type: 3, textContent: 'ta_body' }],
              },
              {
                id: 15,
                type: 2,
                tagName: 'select',
                attributes: { value: 'sel_val' },
                childNodes: [
                  {
                    id: 150,
                    type: 2,
                    tagName: 'optgroup',
                    attributes: { label: 'og_sec' },
                    childNodes: [
                      {
                        id: 16,
                        type: 2,
                        tagName: 'option',
                        attributes: { value: 'opt_val', selected: 'selected' },
                        childNodes: [{ id: 17, type: 3, textContent: 'opt_text' }],
                      },
                    ],
                  },
                  {
                    type: 2,
                    tagName: 'optgroup',
                    attributes: { label: 'nol_og' },
                    childNodes: [{ type: 2, tagName: 'option', attributes: { value: 99 } }],
                  },
                ],
              },
              {
                id: 18,
                type: 2,
                tagName: 'div',
                attributes: {
                  'data-ratata-block': '',
                  class: 'box',
                  rr_width: '100px',
                  rr_height: '50px',
                  'data-pii': 'drop_me',
                },
                textContent: 'drop_block_tc',
                childNodes: [
                  {
                    id: 180,
                    type: 2,
                    tagName: 'span',
                    childNodes: [{ id: 19, type: 3, textContent: 'blocked_child' }, { type: 3, textContent: 'nol' }],
                  },
                ],
              },
              {
                type: 2,
                tagName: 'div',
                attributes: { 'data-sensitive': '1', class: 42 },
                childNodes: [{ type: 3, textContent: 'sens_child' }],
              },
              {
                id: 20,
                type: 2,
                tagName: 'p',
                attributes: { class: 'a ratata-mask b', title: 'masked_p_title', 'data-secret': 'masked_p_data' },
                childNodes: [{ id: 21, type: 3, textContent: 'cls_masked' }, { type: 3 }],
              },
              {
                id: 22,
                type: 2,
                childNodes: [{ id: 23, type: 3, textContent: 'plain_public', attributes: { x: 1 }, childNodes: [] }],
              },
              {
                type: 2,
                tagName: 'input',
                attributes: { type: 'password', value: 123 },
              },
              {
                id: 25,
                type: 2,
                tagName: 'input',
                attributes: { type: 'password', value: 'pw_secret' },
              },
              { type: 2, tagName: 'textarea', attributes: { value: 7 } },
              { type: 2, tagName: 'select', attributes: { value: 8 } },
              { type: 1, name: 'html' },
            ],
          },
        },
      }
      const cleanRich = sanitizeRrwebEvent(richSnap, polAll, stAll)
      const richRoot = (cleanRich.data as { node: RrwebNodeLike; extraKey: unknown[] }).node
      const rc = richRoot.childNodes!
      const undefNum = undefined as unknown as number
      const ogNode = rc[4]!.childNodes![0]!
      const optNode = ogNode.childNodes![0]!

      // Dynamic adds into masked <select>, <optgroup>, <textarea>, and <option> + blocked descendant texts/attributes
      const dynSelectMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 2_100,
          data: {
            source: 0,
            adds: [
              {
                parentId: 15,
                node: {
                  id: 160,
                  type: 2,
                  tagName: 'option',
                  attributes: { value: 'dyn_opt_val', selected: 'true' },
                  childNodes: [{ id: 161, type: 3, textContent: 'dyn_opt_txt' }],
                },
              },
              {
                parentId: 150,
                node: {
                  id: 162,
                  type: 2,
                  tagName: 'option',
                  attributes: { value: 'dyn_og_opt_val' },
                  childNodes: [{ id: 163, type: 3, textContent: 'dyn_og_opt_txt' }],
                },
              },
              { parentId: 13, node: { id: 131, type: 3, textContent: 'dyn_ta_txt' } },
              { parentId: 160, node: { id: 164, type: 3, textContent: 'dyn_opt_child_txt' } },
            ],
            attributes: [
              { id: 16, attributes: { value: 'mut_opt_v', label: 'mut_opt_l', selected: 'true' } },
              { id: 180, attributes: { class: 'keep_cls', 'data-leak': 'drop_desc' } },
            ],
            texts: [{ id: 19, value: 'blocked_desc_text' }],
          },
        },
        polAll,
        stAll,
      )
      const dynSelData = dynSelectMut.data as {
        adds: Array<{ node: RrwebNodeLike }>
        attributes: Array<{ attributes: Record<string, unknown> }>
        texts: Array<{ value: string }>
      }

      const richAllOk =
        JSON.stringify((cleanRich.data as { extraKey: unknown[] }).extraKey) === '["arr\uFFFD",{"k\uFFFD":"v\uFFFD"}]' &&
        (richRoot.attributes as Record<string, unknown>)['meta'] === 'm\uFFFD' &&
        richRoot.textContent === 'doc\uFFFD' &&
        rc[0]!.id === 10 &&
        rc[0]!.type === 2 &&
        rc[0]!.tagName === 'INPUT' &&
        (rc[0] as Record<string, unknown>)['extraProp'] === 'x\uFFFD' &&
        (rc[0]!.attributes as Record<string, unknown>)['value'] === 'chk_val' &&
        (rc[1]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (rc[1]!.attributes as Record<string, unknown>)['placeholder'] === '***' &&
        (rc[1]!.attributes as Record<string, unknown>)['data-testid'] === '***' &&
        (rc[2]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (rc[3]!.attributes as Record<string, unknown>)['value'] === '***' &&
        rc[3]!.childNodes![0]!.textContent === '***' &&
        (rc[4]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (ogNode.attributes as Record<string, unknown>)['label'] === '***' &&
        (optNode.attributes as Record<string, unknown>)['value'] === '***' &&
        !('selected' in (optNode.attributes as Record<string, unknown>)) &&
        optNode.childNodes![0]!.textContent === '***' &&
        (rc[4]!.childNodes![1]!.attributes as Record<string, unknown>)['label'] === '***' &&
        (rc[4]!.childNodes![1]!.childNodes![0]!.attributes as Record<string, unknown>)['value'] === 99 &&
        (rc[5]!.attributes as Record<string, unknown>)['class'] === 'box' &&
        (rc[5]!.attributes as Record<string, unknown>)['rr_width'] === '100px' &&
        (rc[5]!.attributes as Record<string, unknown>)['rr_height'] === '50px' &&
        !('data-pii' in (rc[5]!.attributes as Record<string, unknown>)) &&
        !('textContent' in rc[5]!) &&
        rc[5]!.childNodes!.length === 0 &&
        rc[6]!.childNodes!.length === 0 &&
        (rc[7]!.attributes as Record<string, unknown>)['title'] === '***' &&
        (rc[7]!.attributes as Record<string, unknown>)['data-secret'] === '***' &&
        rc[7]!.childNodes![0]!.textContent === '***' &&
        rc[7]!.childNodes![1]!.textContent === '' &&
        rc[8]!.childNodes![0]!.textContent === 'plain_public' &&
        !('attributes' in rc[8]!.childNodes![0]!) &&
        !('childNodes' in rc[8]!.childNodes![0]!) &&
        (rc[9]!.attributes as Record<string, unknown>)['value'] === 123 &&
        (rc[11]!.attributes as Record<string, unknown>)['value'] === 7 &&
        (rc[12]!.attributes as Record<string, unknown>)['value'] === 8 &&
        !('attributes' in rc[13]!) &&
        !('childNodes' in rc[13]!) &&
        stAll.blockedIds.has(18) &&
        stAll.blockedIds.has(180) &&
        stAll.blockedIds.has(19) &&
        !stAll.blockedIds.has(undefNum) &&
        stAll.maskedIds.has(13) &&
        stAll.maskedIds.has(16) &&
        stAll.maskedIds.has(20) &&
        stAll.maskedIds.has(21) &&
        !stAll.maskedIds.has(22) &&
        !stAll.maskedIds.has(undefNum) &&
        stAll.inputIds.has(10) &&
        stAll.inputIds.has(11) &&
        stAll.inputIds.has(25) &&
        !stAll.inputIds.has(20) &&
        !stAll.inputIds.has(undefNum) &&
        stAll.maskedInputIds.has(11) &&
        stAll.maskedInputIds.has(13) &&
        stAll.maskedInputIds.has(15) &&
        stAll.maskedInputIds.has(16) &&
        stAll.maskedInputIds.has(25) &&
        stAll.maskedInputIds.has(150) &&
        !stAll.maskedInputIds.has(undefNum) &&
        stAll.maskedSelectIds.has(15) &&
        stAll.maskedSelectIds.has(150) &&
        !stAll.maskedSelectIds.has(undefNum) &&
        !stAll.childrenByParent.has(undefNum) &&
        !(stAll.childrenByParent.get(1)?.has(undefNum) ?? false) &&
        stAll.parentByChild.get(11) === 1 &&
        !stAll.parentByChild.has(undefNum) &&
        (dynSelData.adds[0]!.node.attributes as Record<string, unknown>)['value'] === '***' &&
        !('selected' in (dynSelData.adds[0]!.node.attributes as Record<string, unknown>)) &&
        dynSelData.adds[0]!.node.childNodes![0]!.textContent === '***' &&
        (dynSelData.adds[1]!.node.attributes as Record<string, unknown>)['value'] === '***' &&
        dynSelData.adds[1]!.node.childNodes![0]!.textContent === '***' &&
        dynSelData.adds[2]!.node.textContent === '***' &&
        dynSelData.adds[3]!.node.textContent === '***' &&
        dynSelData.attributes[0]!.attributes['value'] === '***' &&
        dynSelData.attributes[0]!.attributes['label'] === '***' &&
        !('selected' in dynSelData.attributes[0]!.attributes) &&
        dynSelData.attributes[1]!.attributes['class'] === 'keep_cls' &&
        !('data-leak' in dynSelData.attributes[1]!.attributes) &&
        dynSelData.texts[0]!.value === ''

      // 3b. Sensitive attribute coverage (all 7 SENSITIVE_TEXT_ATTRS + value + data-* + case-insensitivity + maskInputFn vs maskTextFn + lone surrogate cleaning)
      const polFn = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { password: true, text: false, email: true, textarea: false, select: false },
        maskInputFn: (t) => `[IN:${t.length}]\uD800`,
        maskTextFn: (t) => `[TXT:${t.length}]\uDC00`,
      })
      const stFn = createSanitizeState()
      const fnSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 2_500,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 700,
                  type: 2,
                  tagName: 'input',
                  attributes: {
                    type: 'email',
                    value: 'vv',
                    placeholder: 'ph',
                    'Aria-Label': 'al',
                    'aria-description': 'ad',
                    'aria-valuetext': 'av',
                    title: 'ti',
                    alt: 'at',
                    label: 'lb',
                    'data-testid': 'keep-id',
                    id: 'el-in',
                    nonStr: 42,
                  },
                },
                {
                  id: 701,
                  type: 2,
                  tagName: 'div',
                  attributes: {
                    class: 'ratata-mask',
                    value: 'vv',
                    placeholder: 'ph',
                    'aria-label': 'al',
                    'aria-description': 'ad',
                    'aria-valuetext': 'av',
                    title: 'ti',
                    alt: 'at',
                    label: 'lb',
                    'DATA-Secret': 'ds',
                    'data-ratata-mask': 'dm',
                    id: 'el-div',
                  },
                  childNodes: [
                    {
                      id: 702,
                      type: 2,
                      tagName: 'input',
                      attributes: { type: 'text', value: 'mi', placeholder: 'mp', 'data-x': 'dx' },
                    },
                    {
                      id: 703,
                      type: 2,
                      tagName: 'textarea',
                      attributes: { value: 'mt' },
                      childNodes: [{ id: 704, type: 3, textContent: 'tc' }],
                    },
                    {
                      id: 705,
                      type: 2,
                      tagName: 'select',
                      attributes: { value: 'ms' },
                      childNodes: [
                        {
                          id: 706,
                          type: 2,
                          tagName: 'option',
                          attributes: { value: 'mo', selected: 'true' },
                          childNodes: [{ id: 707, type: 3, textContent: 'ot' }],
                        },
                      ],
                    },
                  ],
                },
                {
                  id: 708,
                  type: 2,
                  tagName: 'option',
                  attributes: { class: 'ratata-mask', value: 'so', selected: 'true' },
                  childNodes: [{ id: 709, type: 3, textContent: 'st' }],
                },
                {
                  id: 710,
                  type: 2,
                  tagName: 'input',
                  attributes: { type: 'hidden', value: 'hd' },
                },
                {
                  id: 711,
                  type: 2,
                  tagName: 'div',
                  attributes: { placeholder: 'pub', 'aria-label': 'pub', title: 'pub', 'data-x': 'pub' },
                },
              ],
            },
          },
        },
        polFn,
        stFn,
      )
      const fnKids = (fnSnap.data as { node: RrwebNodeLike }).node.childNodes!
      const fnInAttrs = fnKids[0]!.attributes as Record<string, unknown>
      const fnDivAttrs = fnKids[1]!.attributes as Record<string, unknown>
      const fnMaskInAttrs = fnKids[1]!.childNodes![0]!.attributes as Record<string, unknown>
      const fnMaskTa = fnKids[1]!.childNodes![1]!
      const fnMaskSel = fnKids[1]!.childNodes![2]!
      const fnSoloOpt = fnKids[2]!
      const fnHidden = fnKids[3]!
      const fnPub = fnKids[4]!.attributes as Record<string, unknown>
      // source:5 on id 701 (in maskedIds ONLY, NOT in maskedInputIds!) kills || state.maskedIds.has(id)
      const fnSrc5MaskedOnly = sanitizeRrwebEvent(
        { type: 3, timestamp: 2_510, data: { source: 5, id: 701, text: 'ab' } },
        polFn,
        stFn,
      )
      const attrsAndHiddenOk =
        fnInAttrs['value'] === '[IN:2]\uFFFD' &&
        fnInAttrs['placeholder'] === '[IN:2]\uFFFD' &&
        fnInAttrs['Aria-Label'] === '[IN:2]\uFFFD' &&
        fnInAttrs['aria-description'] === '[IN:2]\uFFFD' &&
        fnInAttrs['aria-valuetext'] === '[IN:2]\uFFFD' &&
        fnInAttrs['title'] === '[IN:2]\uFFFD' &&
        fnInAttrs['alt'] === '[IN:2]\uFFFD' &&
        fnInAttrs['label'] === '[IN:2]\uFFFD' &&
        fnInAttrs['data-testid'] === '[IN:7]\uFFFD' &&
        fnInAttrs['id'] === 'el-in' &&
        fnInAttrs['nonStr'] === 42 &&
        fnDivAttrs['value'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['placeholder'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['aria-label'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['aria-description'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['aria-valuetext'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['title'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['alt'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['label'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['DATA-Secret'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['data-ratata-mask'] === '[TXT:2]\uFFFD' &&
        fnDivAttrs['id'] === 'el-div' &&
        fnMaskInAttrs['value'] === '[IN:2]\uFFFD' &&
        fnMaskInAttrs['placeholder'] === '[IN:2]\uFFFD' &&
        fnMaskInAttrs['data-x'] === '[IN:2]\uFFFD' &&
        (fnMaskTa.attributes as Record<string, unknown>)['value'] === '[IN:2]\uFFFD' &&
        fnMaskTa.childNodes![0]!.textContent === '[TXT:2]\uFFFD' &&
        (fnMaskSel.attributes as Record<string, unknown>)['value'] === '[IN:2]\uFFFD' &&
        (fnMaskSel.childNodes![0]!.attributes as Record<string, unknown>)['value'] === '[IN:2]\uFFFD' &&
        (fnSoloOpt.attributes as Record<string, unknown>)['value'] === '[IN:2]\uFFFD' &&
        !('selected' in (fnSoloOpt.attributes as Record<string, unknown>)) &&
        fnSoloOpt.childNodes![0]!.textContent === '[TXT:2]\uFFFD' &&
        (fnHidden.attributes as Record<string, unknown>)['value'] === '[IN:2]\uFFFD' &&
        stFn.maskedInputIds.has(710) &&
        fnPub['placeholder'] === 'pub' &&
        fnPub['aria-label'] === 'pub' &&
        fnPub['title'] === 'pub' &&
        fnPub['data-x'] === 'pub' &&
        !stFn.maskedInputIds.has(701) &&
        (fnSrc5MaskedOnly.data as Record<string, unknown>)['text'] === '[IN:2]\uFFFD'

      // 4. Selective policy (maskAllInputs: false) + incremental mutations (removes -> attributes -> adds -> texts order, subtree propagation, dynamic type mutation, blocked add descendants, parentId=0 & non-num)
      const stSel = createSanitizeState()
      const polSel = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { password: false, text: false, email: true, textarea: false, select: false },
      })
      const selSnap = {
        type: 2,
        timestamp: 3_000,
        data: {
          node: {
            id: 1,
            type: 0,
            childNodes: [
              { id: 30, type: 2, tagName: 'input', attributes: { type: 'text', value: 'open_txt' } },
              { id: 31, type: 2, tagName: 'input', attributes: { type: 'email', value: 'sec@mail.test' } },
              { id: 32, type: 2, tagName: 'input', attributes: { type: 'password', value: 'pw_always' } },
              {
                id: 33,
                type: 2,
                tagName: 'textarea',
                attributes: { value: 'open_ta' },
                childNodes: [{ id: 34, type: 3, textContent: 'open_ta_body' }],
              },
              {
                id: 35,
                type: 2,
                tagName: 'select',
                attributes: { value: 'open_sel' },
                childNodes: [
                  {
                    id: 350,
                    type: 2,
                    tagName: 'optgroup',
                    attributes: { label: 'open_og' },
                    childNodes: [
                      {
                        id: 36,
                        type: 2,
                        tagName: 'option',
                        attributes: { value: 'open_opt', selected: 'true' },
                        childNodes: [{ id: 37, type: 3, textContent: 'open_opt_txt' }],
                      },
                    ],
                  },
                ],
              },
              { id: 38, type: 2, tagName: 'div', attributes: { class: 'ratata-block' }, childNodes: [] },
              { id: 39, type: 2, tagName: 'div', attributes: { 'data-ratata-mask': '1' }, childNodes: [{ id: 40, type: 3, textContent: 'm' }] },
              {
                id: 300,
                type: 2,
                tagName: 'div',
                childNodes: [
                  { id: 301, type: 2, tagName: 'span', childNodes: [{ id: 302, type: 3, textContent: 't1' }] },
                  { id: 303, type: 2, tagName: 'span', childNodes: [{ id: 304, type: 3, textContent: 't2' }] },
                  { id: 306, type: 2, tagName: 'span', childNodes: [{ id: 307, type: 3, textContent: 't3' }] },
                ],
              },
              {
                id: 310,
                type: 2,
                tagName: 'div',
                childNodes: [{ id: 311, type: 2, tagName: 'span', childNodes: [{ id: 312, type: 3, textContent: 'm1' }] }],
              },
            ],
          },
        },
      }
      const cleanSelSnap = sanitizeRrwebEvent(selSnap, polSel, stSel)
      const sc = (cleanSelSnap.data as { node: RrwebNodeLike }).node.childNodes!

      const selMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 3_100,
          data: {
            source: 0,
            removes: [
              null,
              'bad',
              { parentId: 'x', id: 303 },
              { parentId: 300, id: 'x' },
              { parentId: 999, id: 303 },
              { parentId: 300, id: 303 },
              { parentId: 300, id: 306 },
            ],
            adds: [
              null,
              'bad',
              {
                parentId: 38,
                node: {
                  id: 41,
                  type: 2,
                  tagName: 'span',
                  childNodes: [{ id: 410, type: 3, textContent: 'drop_blocked_add' }],
                },
              },
              { parentId: 38, node: null },
              { parentId: 39, node: { id: 42, type: 3, textContent: 'mask_added_child' } },
              { parentId: 1, node: { id: 43, type: 3, textContent: 'public_added' } },
              { parentId: 1, node: null },
              { parentId: 'non_num', node: { id: 602, type: 3, textContent: 'unlinked' } },
              { parentId: 301, node: { id: 305, type: 3, textContent: 'blocked_in_same_batch' } },
              { parentId: 301, node: null },
              { parentId: 311, node: { id: 315, type: 3, textContent: 'masked_in_same_batch' } },
              { parentId: 1, node: { id: 306, type: 2, tagName: 'span' } },
            ],
            texts: [
              { id: 38, value: 'blocked_txt_mut' },
              { id: 40, value: 'masked_txt_mut' },
              { id: 43, value: 'public_txt_mut' },
              { id: 40, value: null },
              { id: 'bad', value: 'non_num_id' },
              { id: 302, value: 'must_blank_desc' },
              { id: 304, value: 'evicted_must_blank' },
              { id: 312, value: 'must_mask_desc' },
              { id: 410, value: 'blocked_added_grandchild' },
              { id: 307, value: 'reparented_stays_public' },
            ],
            attributes: [
              { id: 1, attributes: null },
              { id: 38, attributes: { class: 'ok', 'data-secret': 'drop' } },
              { id: 0, attributes: { 'data-ratata-block': '1', 'data-secret': 'drop0' } },
              { id: 44, attributes: { 'data-ratata-block': '1', 'data-secret': 'drop2' } },
              { id: 'bad_id', attributes: { 'data-ratata-block': '1' } },
              { id: 45, attributes: { 'data-ratata-mask': '1' } },
              { id: 'bad_id2', attributes: { 'data-ratata-mask': '1' } },
              { id: 32, attributes: { value: 'pw_attr_mut', placeholder: 'pw_ph_mut', 'data-pw-mut': 'pw_data_sec' } },
              { id: 31, attributes: { value: 'email_attr_mut', 'data-email-mut': 'em_data_sec' } },
              { id: 30, attributes: { value: 'open_attr_mut', 'data-open-mut': 'keep_open_data' } },
              { id: 300, attributes: { class: 'ratata-block', 'data-x': 'drop300' } },
              { id: 310, attributes: { 'data-ratata-mask': '1', title: 'mask310', selected: 'keep' } },
              { id: 500, attributes: { type: 'hidden', value: 'dyn_hid', placeholder: 'hid_ph', 'data-hid': 'hid_sec' } },
              { id: 501, attributes: { type: 'PASSWORD', value: 'dyn_pw', placeholder: 'pw_ph', 'data-dyn-pw': 'dyn_pw_sec' } },
              { id: 502, attributes: { type: 'email', value: 'dyn_em' } },
              { id: 503, attributes: { type: 'text', value: 'dyn_open' } },
              { id: 'bad_t', attributes: { type: 'password', value: 'bad_t_v' } },
              { id: 504, attributes: { type: 123, value: 'num_t_v' } },
            ],
          },
        },
        polSel,
        stSel,
      )
      const mutData = selMut.data as {
        adds: Array<{ parentId?: unknown; node?: RrwebNodeLike | null }>
        texts: Array<{ id: unknown; value: unknown }>
        attributes: Array<{ id: unknown; attributes: Record<string, unknown> | null }>
      }
      // Separate checks: id===0 on data-ratata-mask, parentId===0 linkChild, id===0 dynamic password type, markSubtreeIds already-marked skip, and source:0 without attributes
      const stZeroMask = createSanitizeState()
      const mutZeroAdd = sanitizeRrwebEvent(
        { type: 3, timestamp: 3_149, data: { source: 0, adds: [{ parentId: 0, node: { id: 601, type: 3, textContent: 'c0' } }] } },
        polSel,
        stZeroMask,
      )
      const mutZeroMask = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 3_150,
          data: {
            source: 0,
            attributes: [
              { id: 0, attributes: { 'data-ratata-mask': '1' } },
              { id: 0, attributes: { type: 'password', value: 'pw0' } },
            ],
          },
        },
        polSel,
        stZeroMask,
      )
      stZeroMask.maskedIds.add(800)
      stZeroMask.childrenByParent.set(800, new Set([801]))
      sanitizeRrwebEvent(
        { type: 3, timestamp: 3_150, data: { source: 0, attributes: [{ id: 800, attributes: { 'data-ratata-mask': '1' } }] } },
        polSel,
        stZeroMask,
      )
      const mutNoAttrs = sanitizeRrwebEvent({ type: 3, timestamp: 3_151, data: { source: 0, texts: [] } }, polSel, stZeroMask)

      const inPw = sanitizeRrwebEvent({ type: 3, timestamp: 3_200, data: { source: 5, id: 32, text: 'pw_in' } }, polSel, stSel)
      const inEmail = sanitizeRrwebEvent({ type: 3, timestamp: 3_201, data: { source: 5, id: 31, text: 'em_in' } }, polSel, stSel)
      const inBlocked = sanitizeRrwebEvent({ type: 3, timestamp: 3_202, data: { source: 5, id: 38, text: 'bl_in' } }, polSel, stSel)
      const inOpen = sanitizeRrwebEvent({ type: 3, timestamp: 3_203, data: { source: 5, id: 30, text: 'op_in' } }, polSel, stSel)
      const inNonStr = sanitizeRrwebEvent({ type: 3, timestamp: 3_204, data: { source: 5, id: 32, text: null } }, polSel, stSel)
      const inBadId = sanitizeRrwebEvent({ type: 3, timestamp: 3_205, data: { source: 5, id: 'x', text: 'x_in' } }, polSel, stSel)

      const defArgSnap = sanitizeRrwebEvent({
        type: 2,
        timestamp: 4_000,
        data: { node: { id: 70, type: 2, tagName: 'div', attributes: { class: 'ratata-block' }, childNodes: [] } },
      })
      const snapNullData = sanitizeRrwebEvent({ type: 2, timestamp: 4_001, data: null })
      const snapNullNode = sanitizeRrwebEvent({ type: 2, timestamp: 4_002, data: { node: null, other: 'a\uD800' } })
      const incNullData = sanitizeRrwebEvent({ type: 3, timestamp: 4_003, data: null })
      const incMouseWithText = sanitizeRrwebEvent({
        type: 3,
        timestamp: 4_004,
        data: { source: 2, text: 'keep_mouse_text', label: 'm\uD800' },
      })
      const polTaSel = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { textarea: true, select: true },
      })
      const taSelEv = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 4_005,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 60, type: 2, tagName: 'textarea', attributes: { value: 'ta_s' }, childNodes: [] },
                {
                  id: 61,
                  type: 2,
                  tagName: 'select',
                  attributes: { value: 'se_s' },
                  childNodes: [{ id: 62, type: 2, tagName: 'option', attributes: { value: 'op_s' }, childNodes: [] }],
                },
              ],
            },
          },
        },
        polTaSel,
        createSanitizeState(),
      )
      const taSelKids = (taSelEv.data as { node: RrwebNodeLike }).node.childNodes!

      const selectiveOk =
        (sc[0]!.attributes as Record<string, unknown>)['value'] === 'open_txt' &&
        (sc[1]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (sc[2]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (sc[3]!.attributes as Record<string, unknown>)['value'] === 'open_ta' &&
        sc[3]!.childNodes![0]!.textContent === 'open_ta_body' &&
        (sc[4]!.attributes as Record<string, unknown>)['value'] === 'open_sel' &&
        (sc[4]!.childNodes![0]!.attributes as Record<string, unknown>)['label'] === 'open_og' &&
        (sc[4]!.childNodes![0]!.childNodes![0]!.attributes as Record<string, unknown>)['selected'] === 'true' &&
        sc[4]!.childNodes![0]!.childNodes![0]!.childNodes![0]!.textContent === 'open_opt_txt' &&
        mutData.adds.length === 6 &&
        mutData.adds[0]!.node?.textContent === '***' &&
        mutData.adds[1]!.node?.textContent === 'public_added' &&
        mutData.adds[2]!.node === null &&
        mutData.adds[3]!.parentId === 'non_num' &&
        !stSel.childrenByParent.has(-1) &&
        mutData.adds[4]!.node?.textContent === '***' &&
        mutData.texts[0]!.value === '' &&
        mutData.texts[1]!.value === '***' &&
        mutData.texts[2]!.value === 'public_txt_mut' &&
        mutData.texts[3]!.value === null &&
        mutData.texts[4]!.value === 'non_num_id' &&
        mutData.texts[5]!.value === '' &&
        mutData.texts[6]!.value === '' &&
        mutData.texts[7]!.value === '***' &&
        mutData.texts[8]!.value === '' &&
        mutData.texts[9]!.value === 'reparented_stays_public' &&
        mutData.attributes[0]!.attributes === null &&
        !('data-secret' in mutData.attributes[1]!.attributes!) &&
        mutData.attributes[1]!.attributes!['class'] === 'ok' &&
        stSel.blockedIds.has(0) &&
        stSel.blockedIds.has(44) &&
        stSel.blockedIds.has(41) &&
        stSel.blockedIds.has(410) &&
        stSel.blockedIds.has(300) &&
        stSel.blockedIds.has(301) &&
        stSel.blockedIds.has(302) &&
        stSel.blockedIds.has(305) &&
        !stSel.blockedIds.has(303) &&
        !stSel.blockedIds.has(306) &&
        !stSel.blockedIds.has(307) &&
        !stSel.blockedIds.has(-1) &&
        stSel.maskedIds.has(45) &&
        stSel.maskedIds.has(310) &&
        stSel.maskedIds.has(311) &&
        stSel.maskedIds.has(312) &&
        !stSel.maskedIds.has(-1) &&
        Boolean(mutZeroAdd.data) &&
        stZeroMask.maskedIds.has(0) &&
        stZeroMask.maskedIds.has(601) &&
        stZeroMask.maskedInputIds.has(0) &&
        !stZeroMask.maskedIds.has(801) &&
        Boolean(mutZeroMask.data) &&
        !('attributes' in (mutNoAttrs.data as Record<string, unknown>)) &&
        !('adds' in (mutNoAttrs.data as Record<string, unknown>)) &&
        mutData.attributes[7]!.attributes!['value'] === '***' &&
        mutData.attributes[7]!.attributes!['placeholder'] === '***' &&
        mutData.attributes[7]!.attributes!['data-pw-mut'] === '***' &&
        mutData.attributes[8]!.attributes!['value'] === '***' &&
        mutData.attributes[8]!.attributes!['data-email-mut'] === '***' &&
        mutData.attributes[9]!.attributes!['value'] === 'open_attr_mut' &&
        mutData.attributes[9]!.attributes!['data-open-mut'] === 'keep_open_data' &&
        mutData.attributes[11]!.attributes!['title'] === '***' &&
        mutData.attributes[11]!.attributes!['selected'] === 'keep' &&
        mutData.attributes[12]!.attributes!['value'] === '***' &&
        mutData.attributes[12]!.attributes!['placeholder'] === '***' &&
        mutData.attributes[12]!.attributes!['data-hid'] === '***' &&
        stSel.maskedInputIds.has(500) &&
        mutData.attributes[13]!.attributes!['value'] === '***' &&
        mutData.attributes[13]!.attributes!['placeholder'] === '***' &&
        mutData.attributes[13]!.attributes!['data-dyn-pw'] === '***' &&
        stSel.maskedInputIds.has(501) &&
        mutData.attributes[14]!.attributes!['value'] === '***' &&
        stSel.maskedInputIds.has(502) &&
        mutData.attributes[15]!.attributes!['value'] === 'dyn_open' &&
        !stSel.maskedInputIds.has(503) &&
        !stSel.maskedInputIds.has(-1) &&
        !stSel.parentByChild.has(303) &&
        stSel.parentByChild.get(306) === 1 &&
        stSel.parentByChild.get(301) === 300 &&
        mutData.attributes[17]!.attributes!['value'] === 'num_t_v' &&
        (inPw.data as Record<string, unknown>)['text'] === '***' &&
        (inEmail.data as Record<string, unknown>)['text'] === '***' &&
        (inBlocked.data as Record<string, unknown>)['text'] === '***' &&
        (inOpen.data as Record<string, unknown>)['text'] === 'op_in' &&
        (inNonStr.data as Record<string, unknown>)['text'] === null &&
        (inBadId.data as Record<string, unknown>)['text'] === '***' &&
        ((defArgSnap.data as { node: RrwebNodeLike }).node.childNodes?.length === 0) &&
        snapNullData.data === null &&
        (snapNullNode.data as Record<string, unknown>)['other'] === 'a\uFFFD' &&
        incNullData.data === null &&
        (incMouseWithText.data as Record<string, unknown>)['text'] === 'keep_mouse_text' &&
        (incMouseWithText.data as Record<string, unknown>)['label'] === 'm\uFFFD' &&
        (taSelKids[0]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (taSelKids[1]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (taSelKids[1]!.childNodes![0]!.attributes as Record<string, unknown>)['value'] === '***'

      // Also verify source=0 attributes with maskAllInputs=true masks value on any id, while non-input <link type="text/css"> keeps title unmasked!
      const stAllAttr = createSanitizeState()
      const allAttrMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 4_100,
          data: {
            source: 0,
            attributes: [
              { id: 999, attributes: { value: 'any_val' } },
              { id: 998, attributes: { type: 'text/css', title: 'keep_css_title' } },
            ],
          },
        },
        polAll,
        stAllAttr,
      )
      const allAttrItems = (allAttrMut.data as { attributes: Array<{ attributes: Record<string, unknown> }> }).attributes
      const allAttrMutOk =
        allAttrItems[0]!.attributes['value'] === '***' &&
        allAttrItems[1]!.attributes['title'] === 'keep_css_title' &&
        !stAllAttr.maskedInputIds.has(998)

      // CHAL1-W2-MED-04: LiveNodeMatcher enforces custom blockSelector/maskTextSelector on snapshots & FRESH incremental mutation IDs (including id=0 & state caching)
      const stLive = createSanitizeState()
      const polLive = resolveSanitizePolicy({ maskAllInputs: false, maskInputOptions: { text: false } })
      const liveBlockedSet = new Set([0, 801, 901, 903, 905, 907])
      const liveMaskedSet = new Set([802, 902, 904, 906, 908])
      const liveMatcher = {
        isBlocked: (id: number) => liveBlockedSet.has(id),
        isMasked: (id: number) => liveMaskedSet.has(id),
      }
      const liveSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_000,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 801,
                  type: 2,
                  tagName: 'div',
                  attributes: { 'data-pci': 'card-secret', class: 'pci-box' },
                  childNodes: [{ id: 803, type: 3, textContent: '4111-secret' }],
                },
                {
                  id: 802,
                  type: 2,
                  tagName: 'span',
                  attributes: { title: 'pii-title' },
                  childNodes: [{ id: 804, type: 3, textContent: 'ssn-secret' }],
                },
                {
                  id: 903,
                  type: 2,
                  tagName: 'div',
                  attributes: {},
                  childNodes: [{ id: 930, type: 3, textContent: 'pre-blk' }],
                },
              ],
            },
          },
        },
        polLive,
        stLive,
        // Snapshot only sees 801 & 802; 901..908 are NOT in state before mutations!
        { isBlocked: (id) => id === 801, isMasked: (id) => id === 802 },
      )
      // Mutations hit FRESH ids (0, 901..908) NOT yet in state.blockedIds / state.maskedIds!
      const liveMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_100,
          data: {
            source: 0,
            attributes: [
              { id: 0, attributes: { 'data-leak': 'blk0-leak', class: 'ok0' } },
              { id: 901, attributes: { 'data-leak': 'blk-leak', class: 'ok' } },
              { id: 902, attributes: { title: 'mask-attr' } },
            ],
            adds: [
              { parentId: 903, node: { id: 931, type: 3, textContent: 'blk-add' } },
              { parentId: 904, node: { id: 941, type: 3, textContent: 'mask-add' } },
            ],
            texts: [
              { id: 905, value: 'blk-txt' },
              { id: 906, value: 'mask-txt' },
            ],
          },
        },
        polLive,
        stLive,
        liveMatcher,
      )
      // Verify liveMatcher on source=5 input for BOTH blocked (907) and masked (908) fresh IDs (maskAllInputs=false!)
      const liveInputBlk = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_200, data: { source: 5, id: 907, text: 'secret-blk-in' } },
        polLive,
        stLive,
        liveMatcher,
      )
      const liveInputMask = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_210, data: { source: 5, id: 908, text: 'secret-mask-in' } },
        polLive,
        stLive,
        liveMatcher,
      )
      const liveInputNeg = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_220, data: { source: 5, id: -1, text: 'open-neg' } },
        polLive,
        stLive,
        { isBlocked: () => true, isMasked: () => true },
      )
      const liveInputNan = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_222, data: { source: 5, id: Number.NaN, text: 'open-nan' } },
        polLive,
        createSanitizeState(),
        { isBlocked: () => false, isMasked: () => false },
      )
      const liveInputZeroOpen = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_225, data: { source: 5, id: 0, text: 'open-zero' } },
        polLive,
        createSanitizeState(),
        { isBlocked: () => false, isMasked: () => false },
      )
      const liveTextNeg = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_228, data: { source: 0, texts: [{ id: -1, value: 'keep-neg-txt' }] } },
        polLive,
        createSanitizeState(),
        { isBlocked: () => true, isMasked: () => true },
      )
      const liveInputZeroMask = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_230, data: { source: 5, id: 0, text: 'secret-zero-mask' } },
        polLive,
        createSanitizeState(),
        { isBlocked: () => false, isMasked: (id) => id === 0 },
      )
      const liveSnapJson = JSON.stringify(liveSnap)
      const liveMutJson = JSON.stringify(liveMut)
      const liveMatcherOk =
        !liveSnapJson.includes('card-secret') &&
        !liveSnapJson.includes('4111-secret') &&
        !liveSnapJson.includes('pii-title') &&
        !liveSnapJson.includes('ssn-secret') &&
        !liveMutJson.includes('blk0-leak') &&
        !liveMutJson.includes('blk-leak') &&
        !liveMutJson.includes('mask-attr') &&
        !liveMutJson.includes('blk-add') &&
        !liveMutJson.includes('mask-add') &&
        !liveMutJson.includes('blk-txt') &&
        !liveMutJson.includes('mask-txt') &&
        stLive.blockedIds.has(0) &&
        stLive.blockedIds.has(901) &&
        stLive.blockedIds.has(903) &&
        stLive.blockedIds.has(930) &&
        stLive.blockedIds.has(905) &&
        stLive.maskedIds.has(902) &&
        stLive.maskedIds.has(904) &&
        stLive.maskedIds.has(906) &&
        (liveInputBlk.data as Record<string, unknown>)['text'] === '***' &&
        (liveInputMask.data as Record<string, unknown>)['text'] === '***' &&
        (liveInputNeg.data as Record<string, unknown>)['text'] === '***' &&
        (liveInputNan.data as Record<string, unknown>)['text'] === '***' &&
        (liveInputZeroOpen.data as Record<string, unknown>)['text'] === 'open-zero' &&
        (liveTextNeg.data as { texts: Array<{ value: string }> }).texts[0]!.value === 'keep-neg-txt' &&
        (liveInputZeroMask.data as Record<string, unknown>)['text'] === '***'

      // W3-2: Detached descendant inside dynamically-blocked / dynamically-masked container (same-tick mutate + remove, multi-hop walk, cached target ancestor, reparenting, mismatched remove, cycle guard, source=5)
      const stW32 = createSanitizeState()
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_300,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 7099,
                  type: 2,
                  tagName: 'div',
                  childNodes: [
                    {
                      id: 7000,
                      type: 2,
                      tagName: 'div',
                      childNodes: [
                        { id: 7001, type: 2, tagName: 'span', childNodes: [{ id: 7002, type: 3, textContent: 't1' }] },
                        { id: 7003, type: 2, tagName: 'span', childNodes: [{ id: 7004, type: 3, textContent: 'sib' }] },
                      ],
                    },
                  ],
                },
                {
                  id: 7100,
                  type: 2,
                  tagName: 'div',
                  childNodes: [
                    { id: 7101, type: 2, tagName: 'span', childNodes: [{ id: 7102, type: 3, textContent: 'm1' }] },
                    { id: 7103, type: 2, tagName: 'span' },
                  ],
                },
                {
                  id: 7200,
                  type: 2,
                  tagName: 'div',
                  childNodes: [{ id: 7201, type: 2, tagName: 'span' }],
                },
                { id: 7300, type: 2, tagName: 'div', childNodes: [] },
              ],
            },
          },
        },
        polLive,
        stW32,
      )
      // Live matcher ONLY matches ancestors 7000 (blocked) and 7100 (masked), NOT detached children 7001/7002/7101/7102!
      let w32RootCheckedAfterBlock = false
      const w32Live = {
        isBlocked: (id: number) => {
          if (id === 7099) w32RootCheckedAfterBlock = true
          return id === 7000
        },
        isMasked: (id: number) => id === 7100,
      }
      const w32Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_310,
          data: {
            source: 0,
            // Remove 7001 from 7000 in same batch, reparent 7201 from 7200 -> 7300, and mismatch remove 7103 from 9999
            removes: [
              { parentId: 7000, id: 7001 },
              { parentId: 7200, id: 7201 },
              { parentId: 9999, id: 7103 },
            ],
            attributes: [
              { id: 7001, attributes: { 'aria-label': 'DETACH_ARIA', 'data-ssn': 'DETACH_SSN', class: 'keep_c' } },
            ],
            adds: [{ parentId: 7300, node: { id: 7201, type: 2, tagName: 'span' } }],
            texts: [
              { id: 7002, value: 'DETACH_BLK_TXT' },
              { id: 7102, value: 'DETACH_MSK_TXT' },
            ],
          },
        },
        polLive,
        stW32,
        w32Live,
      )
      // 2-hop texts-only (without attributes on intermediate parent) for detached grandchild under live-blocked container
      const stW32TwoHop = createSanitizeState()
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_320,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 7400,
                  type: 2,
                  tagName: 'div',
                  childNodes: [
                    { id: 7401, type: 2, tagName: 'span', childNodes: [{ id: 7402, type: 3, textContent: 'hi' }] },
                    { id: 7403, type: 2, tagName: 'span' },
                  ],
                },
              ],
            },
          },
        },
        polLive,
        stW32TwoHop,
      )
      const w32TwoHopMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_325,
          data: {
            source: 0,
            removes: [{ parentId: 7400, id: 7401 }],
            texts: [{ id: 7402, value: 'TWO_HOP_DETACH_SECRET' }],
          },
        },
        polLive,
        stW32TwoHop,
        { isBlocked: (id) => id === 7400, isMasked: () => false },
      )
      // Detached source:5 input under dynamically blocked ancestor
      const w32Src5 = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_330, data: { source: 5, id: 7403, text: 'DETACH_INPUT_SECRET' } },
        polLive,
        stW32TwoHop,
        { isBlocked: (id) => id === 7400, isMasked: () => false },
      )
      // Cached ancestor in state.blockedIds / state.maskedIds when live returns false
      const stCached = createSanitizeState()
      stCached.blockedIds.add(7500)
      stCached.parentByChild.set(7501, 7500)
      stCached.maskedIds.add(7600)
      stCached.parentByChild.set(7601, 7600)
      const cachedMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_340,
          data: {
            source: 0,
            texts: [
              { id: 7501, value: 'CACHED_BLK_LEAK' },
              { id: 7601, value: 'CACHED_MSK_LEAK' },
            ],
          },
        },
        polLive,
        stCached,
        { isBlocked: () => false, isMasked: () => false },
      )
      // Cycle guard in parentByChild: 3-node lasso cycle (7701 -> 7702 -> 7703 -> 7702) kills seen.add(cur) removal AND 2-node cycle (7710 -> 7711 -> 7710) kills initial Set([id])!
      const stCycle = createSanitizeState()
      stCycle.parentByChild.set(7701, 7702)
      stCycle.parentByChild.set(7702, 7703)
      stCycle.parentByChild.set(7703, 7702)
      stCycle.parentByChild.set(7710, 7711)
      stCycle.parentByChild.set(7711, 7710)
      let cycleLassoCalls = 0
      const cycleLassoMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_350,
          data: { source: 0, texts: [{ id: 7701, value: 'pub-lasso' }] },
        },
        polLive,
        stCycle,
        {
          isBlocked: () => {
            if (++cycleLassoCalls > 6) throw new Error('cycle_guard_broken')
            return false
          },
          isMasked: () => false,
        },
      )
      let cycle2Calls = 0
      const cycle2Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_355,
          data: { source: 0, texts: [{ id: 7710, value: 'pub-cycle2' }] },
        },
        polLive,
        stCycle,
        {
          isBlocked: () => {
            if (++cycle2Calls > 5) throw new Error('cycle2_guard_broken')
            return false
          },
          isMasked: () => false,
        },
      )

      const w32MutJson = JSON.stringify(w32Mut)
      const w32TwoHopData = w32TwoHopMut.data as { texts: Array<{ value: string }> }
      const cachedMutData = cachedMut.data as { texts: Array<{ value: string }> }
      const cycleLassoData = cycleLassoMut.data as { texts: Array<{ value: string }> }
      const cycle2Data = cycle2Mut.data as { texts: Array<{ value: string }> }
      const w32DetachedOk =
        !w32RootCheckedAfterBlock &&
        !w32MutJson.includes('DETACH_ARIA') &&
        !w32MutJson.includes('DETACH_SSN') &&
        !w32MutJson.includes('DETACH_BLK_TXT') &&
        !w32MutJson.includes('DETACH_MSK_TXT') &&
        stW32.blockedIds.has(7000) &&
        stW32.blockedIds.has(7003) &&
        stW32.maskedIds.has(7100) &&
        stW32.maskedIds.has(7103) &&
        !stW32.parentByChild.has(7001) &&
        stW32.parentByChild.get(7201) === 7300 &&
        stW32.parentByChild.get(7103) === 7100 &&
        w32TwoHopData.texts[0]!.value === '' &&
        stW32TwoHop.blockedIds.has(7400) &&
        stW32TwoHop.blockedIds.has(7403) &&
        !stW32TwoHop.parentByChild.has(7401) &&
        (w32Src5.data as Record<string, unknown>)['text'] === '***' &&
        cachedMutData.texts[0]!.value === '' &&
        cachedMutData.texts[1]!.value === '***' &&
        cycleLassoData.texts[0]!.value === 'pub-lasso' &&
        cycleLassoCalls === 3 &&
        cycle2Data.texts[0]!.value === 'pub-cycle2' &&
        cycle2Calls === 2

      // W4-1 / W4-CHAL1-01: Evicted-subtree fail-closed masking (direct id=0, 1-hop & 2-hop/3-hop outer ancestor eviction, adds into evicted parent, reparented child/grandchild preserved, negative-id guard, cycle guard)
      const stW41 = createSanitizeState()
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_400,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 0, type: 2, tagName: 'div', childNodes: [] },
                {
                  id: 9000,
                  type: 2,
                  tagName: 'div',
                  childNodes: [
                    {
                      id: 9001,
                      type: 2,
                      tagName: 'div',
                      childNodes: [
                        {
                          id: 9002,
                          type: 2,
                          tagName: 'div',
                          childNodes: [
                            { id: 9003, type: 2, tagName: 'span', childNodes: [{ id: 9004, type: 3, textContent: 'i' }] },
                          ],
                        },
                      ],
                    },
                  ],
                },
                {
                  id: 9010,
                  type: 2,
                  tagName: 'div',
                  childNodes: [
                    { id: 9011, type: 2, tagName: 'span', childNodes: [{ id: 9012, type: 3, textContent: 'm' }] },
                    { id: 9013, type: 2, tagName: 'span', childNodes: [{ id: 9014, type: 3, textContent: 's' }] },
                  ],
                },
                { id: 9020, type: 2, tagName: 'div', childNodes: [] },
              ],
            },
          },
        },
        polLive,
        stW41,
      )
      const w41Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_410,
          data: {
            source: 0,
            removes: [
              { parentId: 1, id: 0 },
              { parentId: 1, id: -1 },
              { parentId: 1, id: 9000 },
              { parentId: 9010, id: 9011 },
              { parentId: 1, id: 9010 },
            ],
            adds: [
              { parentId: 9020, node: { id: 9011, type: 2, tagName: 'span' } },
              { parentId: 9011, node: { id: 9015, type: 3, textContent: 'ADD_UNDER_REPARENTED_OK' } },
              {
                parentId: 9001,
                node: {
                  id: 9099,
                  type: 2,
                  tagName: 'span',
                  childNodes: [{ id: 9100, type: 3, textContent: 'ADD_INTO_EVICTED_LEAK' }],
                },
              },
            ],
            attributes: [
              { id: 0, attributes: { 'data-zero': 'ZERO_EVICT_LEAK', class: 'keep0' } },
              { id: 9003, attributes: { 'aria-label': 'OUTER_ARIA_LEAK', 'data-ssn': 'OUTER_DATA_LEAK', class: 'keep3' } },
              { id: 9011, attributes: { 'data-moved': 'MOVED_ATTR_OK' } },
              { id: 9013, attributes: { 'data-sib': 'SIB_EVICT_LEAK' } },
            ],
            texts: [
              { id: 9004, value: 'OUTER_TXT_LEAK' },
              { id: 9012, value: 'MOVED_GC_OK' },
              { id: 9014, value: 'SIB_TXT_LEAK' },
              { id: 'bad', value: 'KEEP_NEG_ID' },
            ],
          },
        },
        polLive,
        stW41,
        { isBlocked: () => false, isMasked: () => false },
      )
      const w41Data = w41Mut.data as {
        adds: Array<{ node?: RrwebNodeLike }>
        attributes: Array<{ attributes: Record<string, unknown> }>
        texts: Array<{ value: string }>
      }
      const w41Json = JSON.stringify(w41Mut)
      // Cycle guard in isInRemovedSubtree (Map subclass with call limit catches missing seen.add / !seen.has without hanging!)
      let remCycleGets = 0
      class GuardedParentMap extends Map<number, number> {
        override get(key: number): number | undefined {
          if (++remCycleGets > 8) throw new Error('removed_subtree_cycle_guard_broken')
          return super.get(key)
        }
      }
      const guardedParents = new GuardedParentMap([
        [9501, 9502],
        [9502, 9501],
        [9510, 9511],
        [9511, 9512],
        [9512, 9511],
      ])
      const stRemCycle = { ...createSanitizeState(), parentByChild: guardedParents }
      const remCycleMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_420,
          data: {
            source: 0,
            removes: [{ parentId: 1, id: 9999 }],
            adds: [
              { parentId: 9501, node: { id: 9601, type: 2, tagName: 'span' } },
              { parentId: 9510, node: { id: 9610, type: 2, tagName: 'span' } },
            ],
          },
        },
        polLive,
        stRemCycle,
      )
      const remCycleAdds = (remCycleMut.data as { adds: unknown[] }).adds
      const w41RemovedSubtreeOk =
        !w41Json.includes('ZERO_EVICT_LEAK') &&
        !w41Json.includes('OUTER_ARIA_LEAK') &&
        !w41Json.includes('OUTER_DATA_LEAK') &&
        !w41Json.includes('SIB_EVICT_LEAK') &&
        !w41Json.includes('OUTER_TXT_LEAK') &&
        !w41Json.includes('SIB_TXT_LEAK') &&
        !w41Json.includes('ADD_INTO_EVICTED_LEAK') &&
        w41Data.attributes[0]!.attributes['class'] === 'keep0' &&
        w41Data.attributes[1]!.attributes['class'] === 'keep3' &&
        w41Data.attributes[2]!.attributes['data-moved'] === 'MOVED_ATTR_OK' &&
        w41Data.adds.length === 2 &&
        w41Data.adds[1]!.node?.textContent === 'ADD_UNDER_REPARENTED_OK' &&
        w41Data.texts[0]!.value === '' &&
        w41Data.texts[1]!.value === 'MOVED_GC_OK' &&
        w41Data.texts[2]!.value === '' &&
        w41Data.texts[3]!.value === 'KEEP_NEG_ID' &&
        stW41.blockedIds.has(0) &&
        stW41.blockedIds.has(9001) &&
        stW41.blockedIds.has(9003) &&
        stW41.blockedIds.has(9004) &&
        stW41.blockedIds.has(9099) &&
        stW41.blockedIds.has(9100) &&
        stW41.blockedIds.has(9013) &&
        stW41.blockedIds.has(9014) &&
        !stW41.blockedIds.has(9011) &&
        !stW41.blockedIds.has(9012) &&
        remCycleAdds.length === 2 &&
        remCycleGets === 6

      // W4-CHAL1-02: Exempt <input> type removal (type: null), unrecognized type ('custom-text', '', ' checkbox '), exempt stay-exempt ('radio', no-type attr mut), non-input (<ol>, <div>) not misclassified, selective maskInputOptions fallback to 'text', and all 6 exempt input types
      const stW42 = createSanitizeState()
      const exemptTypes = ['radio', 'checkbox', 'submit', 'button', 'reset', 'image']
      const w42Snap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_500,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 0, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c0' } },
                { id: 8001, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c1' } },
                { id: 8002, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c2' } },
                { id: 8003, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c3' } },
                { id: 8004, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c4' } },
                { id: 8005, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c5' } },
                { id: 8006, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'c6' } },
                { id: 8007, type: 2, tagName: 'ol', attributes: { type: 'a' } },
                { id: 8008, type: 2, tagName: 'div', attributes: {} },
                ...exemptTypes.map((et, idx) => ({
                  id: 8100 + idx,
                  type: 2,
                  tagName: 'input',
                  attributes: { type: et, value: `ex_${et}` },
                })),
              ],
            },
          },
        },
        polAll,
        stW42,
      )
      const w42SnapKids = (w42Snap.data as { node: RrwebNodeLike }).node.childNodes!
      const exemptAllUnmasked = exemptTypes.every(
        (et, idx) => (w42SnapKids[9 + idx]!.attributes as Record<string, unknown>)['value'] === `ex_${et}`,
      )
      const w42Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_510,
          data: {
            source: 0,
            attributes: [
              { id: 0, attributes: { type: null, 'data-s': 'ZERO_RM_TYPE_LEAK', placeholder: 'ZERO_PH' } },
              { id: 8001, attributes: { type: null, 'data-secret': 'RM_TYPE_DATA_LEAK', placeholder: 'RM_TYPE_PH_LEAK' } },
              { id: 8002, attributes: { type: 'custom-text', 'data-secret': 'CUSTOM_TYPE_LEAK', 'aria-label': 'CUSTOM_ARIA' } },
              { id: 8003, attributes: { type: '', 'data-secret': 'EMPTY_TYPE_LEAK' } },
              { id: 8004, attributes: { type: ' checkbox ', 'data-secret': 'SPACE_TYPE_LEAK' } },
              { id: 8005, attributes: { type: 'RADIO', 'data-keep': 'STAY_EXEMPT_RADIO' } },
              { id: 8006, attributes: { 'data-keep': 'CHK_NO_TYPE_OK' } },
              { id: 8007, attributes: { type: null, title: 'OL_KEEP_TITLE', 'data-ol': 'OL_KEEP_DATA' } },
              { id: 8008, attributes: { type: 'custom-text', title: 'DIV_KEEP_TITLE', 'data-div': 'DIV_KEEP_DATA' } },
            ],
          },
        },
        polAll,
        stW42,
      )
      const w42Attrs = (w42Mut.data as { attributes: Array<{ attributes: Record<string, unknown> }> }).attributes
      // Selective maskAllInputs=false with text=true, email=false: unknown input type maps to 'text' (masked) while explicit 'email' stays unmasked!
      const stW42Sel = createSanitizeState()
      const polW42Sel = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { text: true, email: false, password: true },
      })
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_520,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 8201, type: 2, tagName: 'input', attributes: { type: 'checkbox' } },
                { id: 8202, type: 2, tagName: 'input', attributes: { type: 'checkbox' } },
              ],
            },
          },
        },
        polW42Sel,
        stW42Sel,
      )
      const w42SelMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_525,
          data: {
            source: 0,
            attributes: [
              { id: 8201, attributes: { type: 'custom-text', 'data-s': 'SEL_CUSTOM_LEAK' } },
              { id: 8202, attributes: { type: 'email', 'data-s': 'SEL_EMAIL_OPEN' } },
            ],
          },
        },
        polW42Sel,
        stW42Sel,
      )
      const w42SelAttrs = (w42SelMut.data as { attributes: Array<{ attributes: Record<string, unknown> }> }).attributes
      // Explicit maskAllInputs:true with maskInputOptions:{text:false} kills policy.maskAllInputs -> false in shouldMaskInputType
      const polForceAll = {
        ...polAll,
        maskAllInputs: true,
        maskInputOptions: { ...polAll.maskInputOptions, text: false },
      }
      const forceAllSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_530,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [{ id: 8301, type: 2, tagName: 'input', attributes: { type: 'text', value: 'force_all_v' } }],
            },
          },
        },
        polForceAll,
        createSanitizeState(),
      )
      const forceAllVal = ((forceAllSnap.data as { node: RrwebNodeLike }).node.childNodes![0]!.attributes as Record<string, unknown>)['value']
      const w42InputTypeOk =
        exemptAllUnmasked &&
        w42Attrs[0]!.attributes['data-s'] === '***' &&
        w42Attrs[0]!.attributes['placeholder'] === '***' &&
        w42Attrs[1]!.attributes['data-secret'] === '***' &&
        w42Attrs[1]!.attributes['placeholder'] === '***' &&
        w42Attrs[2]!.attributes['data-secret'] === '***' &&
        w42Attrs[2]!.attributes['aria-label'] === '***' &&
        w42Attrs[3]!.attributes['data-secret'] === '***' &&
        w42Attrs[4]!.attributes['data-secret'] === '***' &&
        w42Attrs[5]!.attributes['data-keep'] === 'STAY_EXEMPT_RADIO' &&
        w42Attrs[6]!.attributes['data-keep'] === 'CHK_NO_TYPE_OK' &&
        w42Attrs[7]!.attributes['title'] === 'OL_KEEP_TITLE' &&
        w42Attrs[7]!.attributes['data-ol'] === 'OL_KEEP_DATA' &&
        w42Attrs[8]!.attributes['title'] === 'DIV_KEEP_TITLE' &&
        w42Attrs[8]!.attributes['data-div'] === 'DIV_KEEP_DATA' &&
        stW42.maskedInputIds.has(0) &&
        stW42.maskedInputIds.has(8001) &&
        stW42.maskedInputIds.has(8002) &&
        stW42.maskedInputIds.has(8003) &&
        stW42.maskedInputIds.has(8004) &&
        !stW42.maskedInputIds.has(8005) &&
        !stW42.maskedInputIds.has(8006) &&
        !stW42.maskedInputIds.has(8007) &&
        !stW42.maskedInputIds.has(8008) &&
        w42SelAttrs[0]!.attributes['data-s'] === '***' &&
        w42SelAttrs[1]!.attributes['data-s'] === 'SEL_EMAIL_OPEN' &&
        stW42Sel.maskedInputIds.has(8201) &&
        !stW42Sel.maskedInputIds.has(8202) &&
        forceAllVal === '***'

      // W6: KNOWN_INPUT_TYPES (14 types, excluding textarea/select), isLiveMaskedInput, prior-tick evictedIds, W5-CHAL1-03 2-hop dropped adds, reattach clearing evictedIds, and live.isMaskedInput branches
      const polKnown = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: {
          color: false,
          date: false,
          'datetime-local': false,
          email: false,
          month: false,
          number: false,
          range: false,
          search: false,
          tel: false,
          text: true,
          time: false,
          url: false,
          week: false,
          textarea: false,
          select: false,
          password: false,
        },
      })
      const polKnownTextFalse = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { text: false, textarea: false, select: false },
      })
      const polKnownTextTrue = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { text: true, textarea: true, select: true },
      })
      const nonTextNonPwTypes = [
        'color',
        'date',
        'datetime-local',
        'email',
        'month',
        'number',
        'range',
        'search',
        'tel',
        'time',
        'url',
        'week',
      ]
      const stKnownAttr = createSanitizeState()
      const knownAttrMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_600,
          data: {
            source: 0,
            attributes: [
              { id: 9701, attributes: { type: 'text', value: 'dyn_txt_sec' } },
              { id: 9702, attributes: { type: 'textarea', title: 'div_ta_ok' } },
              { id: 9703, attributes: { type: 'select', title: 'div_sel_ok' } },
            ],
          },
        },
        polKnown,
        stKnownAttr,
      )
      const knownAttrItems = (knownAttrMut.data as { attributes: Array<{ attributes: Record<string, unknown> }> }).attributes
      const w6InputAndLiveOk =
        nonTextNonPwTypes.every((t) => shouldMaskInputType(t, polKnown) === false) &&
        shouldMaskInputType('password', polKnown) === true &&
        shouldMaskInputType('password', polKnownTextFalse) === true &&
        shouldMaskInputType('text', polKnown) === true &&
        shouldMaskInputType('textarea', polKnown) === true &&
        shouldMaskInputType('select', polKnown) === true &&
        shouldMaskInputType('', polKnown) === true &&
        shouldMaskInputType('hidden', polKnownTextFalse) === true &&
        knownAttrItems[0]!.attributes['value'] === '***' &&
        stKnownAttr.maskedInputIds.has(9701) &&
        knownAttrItems[1]!.attributes['title'] === 'div_ta_ok' &&
        !stKnownAttr.maskedInputIds.has(9702) &&
        knownAttrItems[2]!.attributes['title'] === 'div_sel_ok' &&
        !stKnownAttr.maskedInputIds.has(9703) &&
        isLiveMaskedInput(null, polKnownTextTrue) === false &&
        isLiveMaskedInput('str', polKnownTextTrue) === false &&
        isLiveMaskedInput(
          { isConnected: false, tagName: 'INPUT', getAttribute: () => 'checkbox' },
          polKnownTextFalse,
        ) === true &&
        isLiveMaskedInput({ isConnected: true }, polKnownTextTrue) === false &&
        isLiveMaskedInput({ tagName: 'DIV' }, polKnownTextTrue) === false &&
        isLiveMaskedInput({ tagName: 'INPUT', getAttribute: () => 'checkbox' }, polKnownTextTrue) === false &&
        isLiveMaskedInput({ tagName: 'INPUT' }, polKnownTextTrue) === true &&
        isLiveMaskedInput({ tagName: 'INPUT' }, polKnownTextFalse) === false &&
        isLiveMaskedInput(
          { tagName: 'INPUT', getAttribute: (k: string) => (k === 'type' ? null : 'password') },
          polKnownTextTrue,
        ) === true &&
        isLiveMaskedInput(
          { tagName: 'INPUT', getAttribute: (k: string) => (k === 'type' ? null : 'password') },
          polKnownTextFalse,
        ) === false &&
        isLiveMaskedInput({ tagName: 'INPUT', getAttribute: () => 'HIDDEN' }, polKnownTextFalse) === true &&
        isLiveMaskedInput({ tagName: 'TEXTAREA' }, polKnownTextTrue) === true &&
        isLiveMaskedInput({ tagName: 'TEXTAREA' }, polKnownTextFalse) === false &&
        isLiveMaskedInput({ tagName: 'SELECT' }, polKnownTextTrue) === true &&
        isLiveMaskedInput({ tagName: 'SELECT' }, polKnownTextFalse) === false

      const stW6Ev = createSanitizeState()
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_700,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 800, type: 2, tagName: 'div', childNodes: [] },
                { id: 801, type: 2, tagName: 'span', childNodes: [] },
                { id: 802, type: 3, textContent: 't' },
                { id: 804, type: 2, tagName: 'input', attributes: { type: 'text' } },
                {
                  id: 810,
                  type: 2,
                  tagName: 'div',
                  childNodes: [{ id: 811, type: 2, tagName: 'input', attributes: { type: 'text' } }],
                },
                {
                  id: 2,
                  type: 2,
                  tagName: 'div',
                  childNodes: [
                    { id: 3, type: 2, tagName: 'span', childNodes: [{ id: 4, type: 3, textContent: 'c3' }] },
                  ],
                },
                { id: 5, type: 2, tagName: 'div', childNodes: [] },
              ],
            },
          },
        },
        polLive,
        stW6Ev,
      )
      // Tick 1: evict 800 (for adds), 801 (for attrs), 802 (for texts), 804 (for source:5), and 810 (for reattach)
      sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_710,
          data: {
            source: 0,
            removes: [
              { parentId: 1, id: 800 },
              { parentId: 1, id: 801 },
              { parentId: 1, id: 802 },
              { parentId: 1, id: 804 },
              { parentId: 1, id: 810 },
            ],
          },
        },
        polLive,
        stW6Ev,
      )
      // Tick 2: add into evicted 800 dropped; attr/text/source:5 on evicted 801/802/804 scrubbed; re-add 810 (with child 811) clears evictedIds in Step 2 & sanitizeNode!
      const w6Tick2Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_720,
          data: {
            source: 0,
            adds: [
              { parentId: 800, node: null },
              {
                parentId: 800,
                node: { id: 805, type: 2, tagName: 'span', childNodes: [{ id: 806, type: 3, textContent: 'EV_ADD' }] },
              },
              {
                parentId: 1,
                node: {
                  id: 810,
                  type: 2,
                  tagName: 'div',
                  childNodes: [{ id: 811, type: 2, tagName: 'input', attributes: { type: 'text' } }],
                },
              },
              {
                parentId: 810,
                node: { id: 812, type: 3, textContent: 'FLAT_REATTACH_CHILD_OK' },
              },
            ],
            attributes: [
              { id: 801, attributes: { 'data-sec': 'EV_ATTR_LEAK', class: 'ek' } },
              { id: 810, attributes: { 'data-ok': 'REATTACH_ATTR_OK' } },
            ],
            texts: [
              { id: 802, value: 'EV_TXT_LEAK' },
              { id: 811, value: 'REATTACH_CHILD_TXT_OK' },
            ],
          },
        },
        polLive,
        stW6Ev,
      )
      const w6EvSrc5 = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_730, data: { source: 5, id: 804, text: 'EV_IN_LEAK' } },
        polLive,
        stW6Ev,
      )
      const w6ReattachSrc5 = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_735, data: { source: 5, id: 811, text: 'REATTACH_IN_OK' } },
        polLive,
        stW6Ev,
      )
      const w6LiveNoMethod = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_736, data: { source: 5, id: 811, text: 'OPEN_NO_METHOD' } },
        polLive,
        stW6Ev,
        { isBlocked: () => false, isMasked: () => false },
      )
      const w6LiveFalse = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_737, data: { source: 5, id: 811, text: 'OPEN_FALSE_METHOD' } },
        polLive,
        stW6Ev,
        { isBlocked: () => false, isMasked: () => false, isMaskedInput: () => false },
      )
      const w6LiveTrue = sanitizeRrwebEvent(
        { type: 3, timestamp: 5_738, data: { source: 5, id: 811, text: 'MASK_TRUE_METHOD' } },
        polLive,
        stW6Ev,
        { isBlocked: () => false, isMasked: () => false, isMaskedInput: () => true },
      )
      // W5-CHAL1-03 2-hop dropped adds chain (5 removed -> 10 added under 5 -> 3 added under 10, attrs on 3, texts on flat-tree child 4)
      const w6Chal103Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_740,
          data: {
            source: 0,
            removes: [
              { parentId: 1, id: 2 },
              { parentId: 1, id: 5 },
            ],
            adds: [
              { parentId: 5, node: { id: 10, type: 2, tagName: 'div' } },
              { parentId: 10, node: { id: 3, type: 2, tagName: 'span' } },
            ],
            attributes: [{ id: 3, attributes: { 'data-secret': 'W5_C3_ATTR_LEAK' } }],
            texts: [{ id: 4, value: 'W5_C3_TXT_LEAK' }],
          },
        },
        polLive,
        stW6Ev,
      )
      const w6Tick2Data = w6Tick2Mut.data as {
        adds: unknown[]
        attributes: Array<{ attributes: Record<string, unknown> }>
        texts: Array<{ value: string }>
      }
      const w6Tick2Json = JSON.stringify(w6Tick2Mut)
      const w6Chal103Data = w6Chal103Mut.data as { adds: unknown[] }
      const w6Chal103Json = JSON.stringify(w6Chal103Mut)
      const w6EvictAndChalOk =
        !w6Tick2Json.includes('EV_ADD') &&
        !w6Tick2Json.includes('EV_ATTR_LEAK') &&
        !w6Tick2Json.includes('EV_TXT_LEAK') &&
        w6Tick2Data.adds.length === 2 &&
        w6Tick2Json.includes('FLAT_REATTACH_CHILD_OK') &&
        w6Tick2Data.attributes[0]!.attributes['class'] === 'ek' &&
        w6Tick2Data.attributes[1]!.attributes['data-ok'] === 'REATTACH_ATTR_OK' &&
        w6Tick2Data.texts[0]!.value === '' &&
        w6Tick2Data.texts[1]!.value === 'REATTACH_CHILD_TXT_OK' &&
        !stW6Ev.evictedIds.has(810) &&
        !stW6Ev.evictedIds.has(811) &&
        !stW6Ev.blockedIds.has(804) &&
        stW6Ev.evictedIds.has(804) &&
        (w6EvSrc5.data as Record<string, unknown>)['text'] === '***' &&
        (w6ReattachSrc5.data as Record<string, unknown>)['text'] === 'REATTACH_IN_OK' &&
        (w6LiveNoMethod.data as Record<string, unknown>)['text'] === 'OPEN_NO_METHOD' &&
        (w6LiveFalse.data as Record<string, unknown>)['text'] === 'OPEN_FALSE_METHOD' &&
        (w6LiveTrue.data as Record<string, unknown>)['text'] === '***' &&
        w6Chal103Data.adds.length === 0 &&
        !w6Chal103Json.includes('W5_C3_ATTR_LEAK') &&
        !w6Chal103Json.includes('W5_C3_TXT_LEAK') &&
        stW6Ev.blockedIds.has(10) &&
        stW6Ev.blockedIds.has(3) &&
        stW6Ev.blockedIds.has(4)

      // W7: W6-1/W6-CHAL1-01C sticky maskedInputIds & live.isMaskedInput in sanitizeNode, W6-2 live.isMaskedInput in sanitizeMutationData, and W6-CHAL1-03A/B direct sanitizeMutationData ordering
      const stW7 = createSanitizeState()
      const polW7 = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { text: false, email: true, textarea: false, select: false },
      })
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_800,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 9801, type: 2, tagName: 'input', attributes: { type: 'password', value: 'pw_init' } },
                { id: 9802, type: 2, tagName: 'input', attributes: { type: 'hidden', value: 'hd_init' } },
                { id: 9803, type: 2, tagName: 'input', attributes: { type: 'email', value: 'em_init' } },
                { id: 9804, type: 2, tagName: 'input', attributes: { type: 'text', value: 'open_init' } },
                { id: 9808, type: 2, tagName: 'div', attributes: { title: 'div_init' } },
                { id: 9809, type: 2, tagName: 'input', attributes: { type: 'text', value: 'open_init2' } },
                { id: 9820, type: 2, tagName: 'div', childNodes: [{ id: 9821, type: 2, tagName: 'span' }] },
                { id: 9822, type: 2, tagName: 'div', childNodes: [{ id: 9823, type: 2, tagName: 'span' }] },
                { id: 9824, type: 2, tagName: 'div', childNodes: [{ id: 9825, type: 2, tagName: 'span' }] },
                { id: 9826, type: 2, tagName: 'div', childNodes: [{ id: 9827, type: 2, tagName: 'span' }] },
              ],
            },
          },
        },
        polW7,
        stW7,
      )
      // W6-1 / W6-CHAL1-01C: Checkout FullSnapshot with demoted types (no live) stays sticky-masked
      const w7CheckoutSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_810,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 9801, type: 2, tagName: 'input', attributes: { type: 'text', value: 'PW_CO_LEAK' } },
                { id: 9802, type: 2, tagName: 'input', attributes: { type: 'checkbox', value: 'HD_CO_LEAK' } },
                { id: 9803, type: 2, tagName: 'input', attributes: { type: 'text', value: 'EM_CO_LEAK' } },
                { id: 9804, type: 2, tagName: 'input', attributes: { type: 'text', value: 'OPEN_CO_OK' } },
              ],
            },
          },
        },
        polW7,
        stW7,
      )
      const w7CoKids = (w7CheckoutSnap.data as { node: RrwebNodeLike }).node.childNodes!
      // sanitizeNode live.isMaskedInput branch (id-matched masked, id-less unmasked, live-false unmasked, missing-method unmasked)
      const w7LiveSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_815,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 9805, type: 2, tagName: 'input', attributes: { type: 'text', value: 'LIVE_NODE_LEAK' } },
                { type: 2, tagName: 'input', attributes: { type: 'text', value: 'IDLESS_NODE_OK' } },
                { id: 9806, type: 2, tagName: 'input', attributes: { type: 'text', value: 'LIVE_OPEN_OK' } },
              ],
            },
          },
        },
        polW7,
        stW7,
        { isBlocked: () => false, isMasked: () => false, isMaskedInput: (id) => id !== 9806 },
      )
      const w7LiveSnapKids = (w7LiveSnap.data as { node: RrwebNodeLike }).node.childNodes!
      const w7NoMethSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_816,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [{ id: 9807, type: 2, tagName: 'input', attributes: { type: 'text', value: 'NOMETH_OK' } }],
            },
          },
        },
        polW7,
        stW7,
        { isBlocked: () => false, isMasked: () => false },
      )
      const w7NoMethVal = (
        (w7NoMethSnap.data as { node: RrwebNodeLike }).node.childNodes![0]!.attributes as Record<string, unknown>
      )['value']
      // W6-2 live.isMaskedInput in sanitizeMutationData attributes (input vs non-input div vs live-false vs no-method)
      const w7AttrLiveMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_820,
          data: {
            source: 0,
            attributes: [
              { id: 9804, attributes: { value: 'ATTR_LIVE_LEAK', type: 'text' } },
              { id: 9808, attributes: { title: 'DIV_KEEP_NOT_INPUT' } },
              { id: 9809, attributes: { value: 'INP_LIVE_FALSE_OK' } },
            ],
          },
        },
        polW7,
        stW7,
        { isBlocked: () => false, isMasked: () => false, isMaskedInput: (id) => id !== 9809 },
      )
      const w7AttrLiveItems = (
        w7AttrLiveMut.data as { attributes: Array<{ attributes: Record<string, unknown> }> }
      ).attributes
      const w7AttrNoMeth = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_821,
          data: { source: 0, attributes: [{ id: 9809, attributes: { value: 'ATTR_NOMETH_OK' } }] },
        },
        polW7,
        stW7,
        { isBlocked: () => false, isMasked: () => false },
      )
      const w7AttrNoMethVal = (
        w7AttrNoMeth.data as { attributes: Array<{ attributes: Record<string, unknown> }> }
      ).attributes[0]!.attributes['value']

      // W6-CHAL1-03A & 03B: Direct sanitizeMutationData ordering (adds new .ratata-block & live-blocked + child attributes, type!==2 guard, id-less guard, AND child-before-parent attributes for attr-block, attr-mask, live-block, live-mask, and bad_id attr-block strip)
      const w7Chal3Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_830,
          data: {
            source: 0,
            adds: [
              {
                parentId: 1,
                node: {
                  id: 9810,
                  type: 2,
                  tagName: 'div',
                  attributes: { class: 'ratata-block', 'data-p': 'DROP_P10' },
                  childNodes: [],
                },
              },
              { parentId: 9810, node: { id: 9811, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
              {
                parentId: 1,
                node: {
                  id: 9812,
                  type: 2,
                  tagName: 'div',
                  childNodes: [{ id: 9813, type: 2, tagName: 'span', attributes: {}, childNodes: [] }],
                },
              },
              {
                parentId: 1,
                node: {
                  id: 9814,
                  type: 3,
                  attributes: { class: 'ratata-block' },
                  textContent: 'TXT_NODE_NOT_ELEM_OK',
                },
              },
              {
                parentId: 1,
                node: {
                  type: 2,
                  tagName: 'span',
                  attributes: { title: 'IDLESS_ADD_OK' },
                  childNodes: [{ id: 9815, type: 2, tagName: 'em', attributes: {}, childNodes: [] }],
                },
              },
            ],
            attributes: [
              { id: 9811, attributes: { 'data-secret': 'W6_C3A_ATTR_LEAK', class: 'k11' } },
              { id: 9813, attributes: { 'data-secret': 'W6_C3A_LIVE_LEAK', class: 'k13' } },
              { id: 9815, attributes: { 'data-keep': 'IDLESS_CHILD_OK' } },
              { id: 9821, attributes: { 'data-secret': 'W6_C3B_BLK_LEAK', class: 'k21' } },
              { id: 9820, attributes: { class: 'ratata-block' } },
              { id: 9823, attributes: { title: 'W6_C3B_MSK_LEAK' } },
              { id: 9822, attributes: { 'data-ratata-mask': '1' } },
              { id: 9825, attributes: { 'data-secret': 'W6_C3B_LBLK_LEAK', class: 'k25' } },
              { id: 9824, attributes: { class: 'k24' } },
              { id: 9827, attributes: { title: 'W6_C3B_LMSK_LEAK' } },
              { id: 9826, attributes: { class: 'k26' } },
              { id: 'bad_blk', attributes: { 'data-ratata-block': '1', 'data-secret': 'W6_C3B_BAD_LEAK', class: 'kbad' } },
            ],
          },
        },
        polW7,
        stW7,
        {
          isBlocked: (id) => id === 9812 || id === 9824 || typeof id !== 'number',
          isMasked: (id) => id === 9826,
        },
      )
      const w7Chal3Data = w7Chal3Mut.data as {
        adds: Array<{ node?: RrwebNodeLike }>
        attributes: Array<{ attributes: Record<string, unknown> }>
      }
      const w7Chal3Json = JSON.stringify(w7Chal3Mut)
      const w7AllOk =
        (w7CoKids[0]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (w7CoKids[1]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (w7CoKids[2]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (w7CoKids[3]!.attributes as Record<string, unknown>)['value'] === 'OPEN_CO_OK' &&
        (w7LiveSnapKids[0]!.attributes as Record<string, unknown>)['value'] === '***' &&
        (w7LiveSnapKids[1]!.attributes as Record<string, unknown>)['value'] === 'IDLESS_NODE_OK' &&
        (w7LiveSnapKids[2]!.attributes as Record<string, unknown>)['value'] === 'LIVE_OPEN_OK' &&
        w7NoMethVal === 'NOMETH_OK' &&
        w7AttrLiveItems[0]!.attributes['value'] === '***' &&
        w7AttrLiveItems[1]!.attributes['title'] === 'DIV_KEEP_NOT_INPUT' &&
        w7AttrLiveItems[2]!.attributes['value'] === 'INP_LIVE_FALSE_OK' &&
        w7AttrNoMethVal === 'ATTR_NOMETH_OK' &&
        w7Chal3Data.adds.length === 4 &&
        w7Chal3Data.adds[2]!.node?.textContent === 'TXT_NODE_NOT_ELEM_OK' &&
        (w7Chal3Data.adds[3]!.node?.attributes as Record<string, unknown>)['title'] === 'IDLESS_ADD_OK' &&
        !w7Chal3Json.includes('DROP_P10') &&
        !w7Chal3Json.includes('W6_C3A_ATTR_LEAK') &&
        !w7Chal3Json.includes('W6_C3A_LIVE_LEAK') &&
        !w7Chal3Json.includes('W6_C3B_BLK_LEAK') &&
        !w7Chal3Json.includes('W6_C3B_MSK_LEAK') &&
        !w7Chal3Json.includes('W6_C3B_LBLK_LEAK') &&
        !w7Chal3Json.includes('W6_C3B_LMSK_LEAK') &&
        !w7Chal3Json.includes('W6_C3B_BAD_LEAK') &&
        w7Chal3Data.attributes[0]!.attributes['class'] === 'k11' &&
        w7Chal3Data.attributes[1]!.attributes['class'] === 'k13' &&
        w7Chal3Data.attributes[2]!.attributes['data-keep'] === 'IDLESS_CHILD_OK' &&
        w7Chal3Data.attributes[3]!.attributes['class'] === 'k21' &&
        w7Chal3Data.attributes[5]!.attributes['title'] === '***' &&
        w7Chal3Data.attributes[7]!.attributes['class'] === 'k25' &&
        w7Chal3Data.attributes[9]!.attributes['title'] === '***' &&
        w7Chal3Data.attributes[11]!.attributes['class'] === 'kbad' &&
        !stW7.blockedIds.has(9814) &&
        !stW7.blockedIds.has(9815) &&
        !stW7.blockedIds.has(-1)

      // W8: W7-CHAL1-02 sticky maskedInputIds & live.isMaskedInput on textarea/select in sanitizeNode + sticky blockedIds/maskedIds + W7-CHAL1-05 (03C/03D/03E/03F/03G) direct sanitizeMutationData ordering
      const stW8 = createSanitizeState()
      const polW8 = resolveSanitizePolicy({
        maskAllInputs: false,
        maskInputOptions: { ...ALL_MASKED_INPUT_OPTIONS, textarea: false, select: false, text: false },
      })
      // Snapshot 1: .ratata-mask on textarea(9901) and select(9902), plus existing plain div(9920)
      sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_900,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 9901,
                  type: 2,
                  tagName: 'textarea',
                  attributes: { class: 'ratata-mask', value: 'ta_init' },
                  childNodes: [{ id: 99010, type: 3, textContent: 'ta_txt_init' }],
                },
                {
                  id: 9902,
                  type: 2,
                  tagName: 'select',
                  attributes: { class: 'ratata-mask', value: 'opt_init' },
                  childNodes: [
                    {
                      id: 99020,
                      type: 2,
                      tagName: 'option',
                      attributes: { value: 'opt_init', selected: true },
                      childNodes: [{ id: 99021, type: 3, textContent: 'opt_txt_init' }],
                    },
                  ],
                },
                { id: 9903, type: 2, tagName: 'div', attributes: { class: 'ratata-block' }, childNodes: [] },
                { id: 9904, type: 2, tagName: 'div', attributes: { class: 'ratata-mask' }, childNodes: [] },
                { id: 9920, type: 2, tagName: 'div', attributes: {}, childNodes: [] },
              ],
            },
          },
        },
        polW8,
        stW8,
      )
      // Simulate post-reset rotation: clear non-monotonic sets (maskedIds, maskedSelectIds, inputIds, maps) while retaining blockedIds & maskedInputIds
      stW8.maskedIds.clear()
      stW8.maskedSelectIds.clear()
      stW8.inputIds.clear()
      stW8.childrenByParent.clear()
      stW8.parentByChild.clear()
      // Snapshot 2 (post-reset / periodic checkout) after .ratata-mask & .ratata-block removed!
      const w8DemotedSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_910,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 9901,
                  type: 2,
                  tagName: 'textarea',
                  attributes: { class: '', value: 'SECRET_TA_DEMOTED' },
                  childNodes: [{ id: 99010, type: 3, textContent: 'SECRET_TA_TEXT_DEMOTED' }],
                },
                {
                  id: 9902,
                  type: 2,
                  tagName: 'select',
                  attributes: { class: '', value: 'SECRET_OPT_VAL_DEMOTED' },
                  childNodes: [
                    {
                      id: 99020,
                      type: 2,
                      tagName: 'option',
                      attributes: { value: 'SECRET_OPT_VAL_DEMOTED', selected: true },
                      childNodes: [{ id: 99021, type: 3, textContent: 'SECRET_OPT_TEXT_DEMOTED' }],
                    },
                  ],
                },
                {
                  id: 9903,
                  type: 2,
                  tagName: 'div',
                  attributes: { class: '', 'data-secret': 'SECRET_BLK_DEMOTED' },
                  childNodes: [{ id: 99030, type: 3, textContent: 'SECRET_BLK_CHILD_DEMOTED' }],
                },
                { id: 9920, type: 2, tagName: 'div', attributes: {}, childNodes: [] },
              ],
            },
          },
        },
        polW8,
        stW8,
      )
      // Verify re-populated maskedIds (for textarea 9901) & maskedSelectIds (for select 9902) mask subsequent mutations!
      const w8PostDemoteMut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_912,
          data: {
            source: 0,
            adds: [
              {
                parentId: 9902,
                node: {
                  id: 99022,
                  type: 2,
                  tagName: 'option',
                  attributes: { value: 'SECRET_NEW_OPT_VAL', selected: true },
                  childNodes: [{ id: 99023, type: 3, textContent: 'SECRET_NEW_OPT_TXT' }],
                },
              },
            ],
            texts: [{ id: 9901, value: 'SECRET_TA_POST_TXT' }],
          },
        },
        polW8,
        stW8,
      )
      // Live-only textarea/select (NOT in maskedInputIds) + id-less textarea/select + live-false + missing isMaskedInput
      const w8LiveTaSelSnap = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_915,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                {
                  id: 9905,
                  type: 2,
                  tagName: 'textarea',
                  attributes: { value: 'LIVE_TA_SECRET' },
                  childNodes: [{ id: 99050, type: 3, textContent: 'LIVE_TA_TXT' }],
                },
                {
                  id: 9906,
                  type: 2,
                  tagName: 'select',
                  attributes: { value: 'LIVE_SEL_SECRET' },
                  childNodes: [
                    {
                      id: 99060,
                      type: 2,
                      tagName: 'option',
                      attributes: { value: 'LIVE_OPT_VAL', selected: true },
                      childNodes: [{ id: 99061, type: 3, textContent: 'LIVE_OPT_TXT' }],
                    },
                  ],
                },
                { type: 2, tagName: 'textarea', attributes: { value: 'IDLESS_TA_OK' }, childNodes: [] },
                { type: 2, tagName: 'select', attributes: { value: 'IDLESS_SEL_OK' }, childNodes: [] },
                { id: 9907, type: 2, tagName: 'textarea', attributes: { value: 'LIVE_FALSE_TA_OK' }, childNodes: [] },
                { id: 9908, type: 2, tagName: 'select', attributes: { value: 'LIVE_FALSE_SEL_OK' }, childNodes: [] },
              ],
            },
          },
        },
        polW8,
        stW8,
        {
          isBlocked: () => false,
          isMasked: () => false,
          isMaskedInput: (id) => id === 9905 || id === 9906,
        },
      )
      const w8NoMethTaSel = sanitizeRrwebEvent(
        {
          type: 2,
          timestamp: 5_916,
          data: {
            node: {
              id: 1,
              type: 0,
              childNodes: [
                { id: 9907, type: 2, tagName: 'textarea', attributes: { value: 'NOMETH_TA_OK' }, childNodes: [] },
                { id: 9908, type: 2, tagName: 'select', attributes: { value: 'NOMETH_SEL_OK' }, childNodes: [] },
              ],
            },
          },
        },
        polW8,
        stW8,
        { isBlocked: () => false, isMasked: () => false },
      )
      // Verify live-only textarea(9905) & select(9906) did NOT permanently taint maskedInputIds / maskedIds / maskedSelectIds
      const w8LiveNoTaint =
        !stW8.maskedInputIds.has(9905) &&
        !stW8.maskedIds.has(9905) &&
        !stW8.maskedInputIds.has(9906) &&
        !stW8.maskedSelectIds.has(9906)

      // W7-CHAL1-05 (03C, 03D, 03E, 03F, 03G-block, 03G-mask) direct sanitizeMutationData WITHOUT live!
      const w8Chal5Mut = sanitizeRrwebEvent(
        {
          type: 3,
          timestamp: 5_920,
          data: {
            source: 0,
            adds: [
              // 03C: new .ratata-mask + flat child
              { parentId: 1, node: { id: 9910, type: 2, tagName: 'div', attributes: { class: 'ratata-mask' }, childNodes: [] } },
              { parentId: 9910, node: { id: 9911, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
              // 03D: new <input type="password">
              { parentId: 1, node: { id: 9912, type: 2, tagName: 'input', attributes: { type: 'password' }, childNodes: [] } },
              // 03E: new child under existing div(9920) that gains .ratata-block in same-batch attributes
              { parentId: 9920, node: { id: 9921, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
              // 03F: wrapper containing nested .ratata-block(9931) + flat grandchild(9932)
              {
                parentId: 1,
                node: {
                  id: 9930,
                  type: 2,
                  tagName: 'div',
                  attributes: {},
                  childNodes: [{ id: 9931, type: 2, tagName: 'div', attributes: { class: 'ratata-block' }, childNodes: [] }],
                },
              },
              { parentId: 9931, node: { id: 9932, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
              // 03G-block: new div(9940) with nested secret child(9941) + flat child(9942), gains .ratata-block in attributes
              {
                parentId: 1,
                node: {
                  id: 9940,
                  type: 2,
                  tagName: 'div',
                  attributes: { 'data-p': 'LEAK_03G_BLK_PARENT' },
                  childNodes: [{ id: 9941, type: 3, textContent: 'LEAK_03G_BLK_NESTED' }],
                },
              },
              { parentId: 9940, node: { id: 9942, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
              // 03G-mask: new div(9950) with nested text(9951) + flat child(9952), gains .ratata-mask in attributes
              {
                parentId: 1,
                node: {
                  id: 9950,
                  type: 2,
                  tagName: 'div',
                  attributes: { 'data-p': 'LEAK_03G_MSK_PARENT' },
                  childNodes: [{ id: 9951, type: 3, textContent: 'LEAK_03G_MSK_NESTED' }],
                },
              },
              { parentId: 9950, node: { id: 9952, type: 2, tagName: 'span', attributes: {}, childNodes: [] } },
            ],
            attributes: [
              { id: 9911, attributes: { 'data-secret': 'LEAK_03C' } },
              { id: 9912, attributes: { placeholder: 'LEAK_03D_PH', 'data-secret': 'LEAK_03D_DATA', value: 'LEAK_03D_VAL' } },
              { id: 9920, attributes: { class: 'ratata-block' } },
              { id: 9921, attributes: { 'data-secret': 'LEAK_03E', class: 'k9921' } },
              { id: 9932, attributes: { 'data-secret': 'LEAK_03F', class: 'k9932' } },
              { id: 9940, attributes: { class: 'ratata-block' } },
              { id: 9942, attributes: { 'data-secret': 'LEAK_03G_BLK_FLAT', class: 'k9942' } },
              { id: 9950, attributes: { class: 'ratata-mask' } },
              { id: 9952, attributes: { 'data-secret': 'LEAK_03G_MSK_FLAT' } },
            ],
          },
        },
        polW8,
        stW8,
      )
      const w8DemotedJson = JSON.stringify(w8DemotedSnap)
      const w8PostDemoteJson = JSON.stringify(w8PostDemoteMut)
      const w8LiveTaSelKids = (w8LiveTaSelSnap.data as { node: RrwebNodeLike }).node.childNodes!
      const w8LiveTaSelJson = JSON.stringify(w8LiveTaSelSnap)
      const w8NoMethKids = (w8NoMethTaSel.data as { node: RrwebNodeLike }).node.childNodes!
      const w8Chal5Data = w8Chal5Mut.data as {
        adds: Array<{ node?: RrwebNodeLike }>
        attributes: Array<{ attributes: Record<string, unknown> }>
      }
      const w8Chal5Json = JSON.stringify(w8Chal5Mut)
      const w8DemotedKids = (w8DemotedSnap.data as { node: RrwebNodeLike }).node.childNodes!
      const w8AllOk =
        !w8DemotedJson.includes('SECRET_TA_DEMOTED') &&
        !w8DemotedJson.includes('SECRET_TA_TEXT_DEMOTED') &&
        !w8DemotedJson.includes('SECRET_OPT_VAL_DEMOTED') &&
        !w8DemotedJson.includes('SECRET_OPT_TEXT_DEMOTED') &&
        !w8DemotedJson.includes('"selected":true') &&
        !w8DemotedJson.includes('SECRET_BLK_DEMOTED') &&
        !w8DemotedJson.includes('SECRET_BLK_CHILD_DEMOTED') &&
        w8DemotedKids[2]!.childNodes!.length === 0 &&
        !w8PostDemoteJson.includes('SECRET_NEW_OPT_VAL') &&
        !w8PostDemoteJson.includes('SECRET_NEW_OPT_TXT') &&
        !w8PostDemoteJson.includes('"selected":true') &&
        !w8PostDemoteJson.includes('SECRET_TA_POST_TXT') &&
        !w8LiveTaSelJson.includes('LIVE_TA_SECRET') &&
        !w8LiveTaSelJson.includes('LIVE_TA_TXT') &&
        !w8LiveTaSelJson.includes('LIVE_SEL_SECRET') &&
        !w8LiveTaSelJson.includes('LIVE_OPT_VAL') &&
        !w8LiveTaSelJson.includes('LIVE_OPT_TXT') &&
        (w8LiveTaSelKids[2]!.attributes as Record<string, unknown>)['value'] === 'IDLESS_TA_OK' &&
        (w8LiveTaSelKids[3]!.attributes as Record<string, unknown>)['value'] === 'IDLESS_SEL_OK' &&
        (w8LiveTaSelKids[4]!.attributes as Record<string, unknown>)['value'] === 'LIVE_FALSE_TA_OK' &&
        (w8LiveTaSelKids[5]!.attributes as Record<string, unknown>)['value'] === 'LIVE_FALSE_SEL_OK' &&
        (w8NoMethKids[0]!.attributes as Record<string, unknown>)['value'] === 'NOMETH_TA_OK' &&
        (w8NoMethKids[1]!.attributes as Record<string, unknown>)['value'] === 'NOMETH_SEL_OK' &&
        w8LiveNoTaint &&
        !w8Chal5Json.includes('LEAK_03C') &&
        !w8Chal5Json.includes('LEAK_03D_PH') &&
        !w8Chal5Json.includes('LEAK_03D_DATA') &&
        !w8Chal5Json.includes('LEAK_03D_VAL') &&
        !w8Chal5Json.includes('LEAK_03E') &&
        !w8Chal5Json.includes('LEAK_03F') &&
        !w8Chal5Json.includes('LEAK_03G_BLK_PARENT') &&
        !w8Chal5Json.includes('LEAK_03G_BLK_NESTED') &&
        !w8Chal5Json.includes('LEAK_03G_BLK_FLAT') &&
        !w8Chal5Json.includes('LEAK_03G_MSK_PARENT') &&
        !w8Chal5Json.includes('LEAK_03G_MSK_NESTED') &&
        !w8Chal5Json.includes('LEAK_03G_MSK_FLAT') &&
        w8Chal5Data.adds.length === 7 &&
        w8Chal5Data.attributes[0]!.attributes['data-secret'] === '***' &&
        w8Chal5Data.attributes[1]!.attributes['value'] === '***' &&
        w8Chal5Data.attributes[3]!.attributes['class'] === 'k9921' &&
        w8Chal5Data.attributes[4]!.attributes['class'] === 'k9932' &&
        w8Chal5Data.attributes[6]!.attributes['class'] === 'k9942' &&
        w8Chal5Data.attributes[8]!.attributes['data-secret'] === '***' &&
        stW8.blockedIds.has(9921) &&
        stW8.blockedIds.has(9931) &&
        stW8.blockedIds.has(9932) &&
        stW8.blockedIds.has(9941) &&
        stW8.blockedIds.has(9942) &&
        stW8.maskedIds.has(9951) &&
        stW8.maskedIds.has(9952)

      const edgeMap = {
        helpersOk,
        cfgOk,
        richAllOk,
        attrsAndHiddenOk,
        selectiveOk,
        allAttrMutOk,
        liveMatcherOk,
        w32DetachedOk,
        w41RemovedSubtreeOk,
        w42InputTypeOk,
        w6InputAndLiveOk,
        w6EvictAndChalOk,
        w7AllOk,
        w8AllOk,
      }
      failedEdges = [
        ...failedEdges,
        ...Object.entries(edgeMap)
          .filter(([, ok]) => !ok)
          .map(([k]) => k),
      ]
      }

      observe('result', {
        passwordMasked: cfg.maskInputOptions.password === true,
        allDefaultsTrue: all16True && Object.keys(ALL_MASKED_INPUT_OPTIONS).length === 16,
        placeholderOk: maskedPw === '***',
        surrogateClean: surrogateFixed,
        includesDefaultBlock: cfg.blockSelector.includes('.ratata-block, [data-ratata-block], [data-sensitive]'),
        includesDefaultMaskText: cfg.maskTextSelector.includes(
          '.ratata-mask, [data-ratata-mask], .ratata-block, [data-ratata-block], [data-sensitive]',
        ),
        includesCustomBlock: h.customBlockSelector ? cfg.blockSelector.includes(h.customBlockSelector) : false,
        includesCustomMaskText: h.customMaskTextSelector
          ? cfg.maskTextSelector.includes(h.customMaskTextSelector)
          : false,
        zeroPlaintextLeak,
        exhaustiveEdgesOk: failedEdges.length === 0 ? true : failedEdges,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'replay masking privacy invariants', crash, undefined) ?? pass
    return differs('result', 'replay masking privacy invariants', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects unmasked password option',
      law: 'replay masking privacy invariants',
      history: { constructed: 'caller-tries-unmasking-password-and-custom-selectors' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), passwordMasked: false } }
            : o,
        ),
    },
  ],
})

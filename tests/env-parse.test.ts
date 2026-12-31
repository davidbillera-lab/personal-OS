import { processEnv, resetEnv } from '@next/env'
import { describe, expect, it } from 'vitest'
import { decodeEnvFile, environmentWarning, parseEnv } from '../lib/env-parse'

// What Next itself would load from these contents (no files are read).
function nextLoads(contents: string): Record<string, string> {
  const fail = (...args: unknown[]) => {
    throw new Error(String(args[0]))
  }
  const [, parsed] = processEnv([{ path: 'fixture', contents, env: {} }], '', { info: () => {}, error: fail }, true)
  const out = Object.fromEntries(Object.entries(parsed ?? {}).map(([k, v]) => [k, v ?? '']))
  resetEnv() // Next keeps what it loads; a later fixture must not see it
  return out
}

// Next's result without the empty values, which we report as problems instead of importing.
const nextNonEmpty = (contents: string) =>
  Object.fromEntries(Object.entries(nextLoads(contents)).filter(([, v]) => v !== ''))
const ours = (contents: string) => Object.fromEntries(parseEnv(contents).entries.map(e => [e.key, e.value]))
const codes = (contents: string) => parseEnv(contents).entries.flatMap(e => e.warnings.map(w => w.code))

const PEM = '-----BEGIN FAKE KEY-----\nAAAAfake+line/one\nBBBBfaketwo==\n-----END FAKE KEY-----'

const FIXTURES: string[] = [
  'ZQA=plain',
  'ZQA="double"\nZQB=\'single\'\nZQC=`backtick`',
  'ZQA="a\\nb\\rc"',
  "ZQA='a\\nb'\nZQB=`a\\nb`\nZQC=a\\nb",
  'ZQA=a=b==c',
  'ZQA="a # b"\nZQB=\'#c\'\nZQC=`d#e`',
  'ZQA=value # comment',
  'ZQA=value#comment',
  'ZQA="value" # comment\nZQB="value"#comment',
  'ZQA=#only a comment',
  '# full line\n\n   \n  # indented\nZQA=1',
  'export ZQA=1\nexport   ZQB="2"\n  export ZQC=3',
  'export ZQA\nZQB=2',
  'export =odd',
  'export\nZQA=1',
  'ZQA=1\r\nZQB=2\r\n',
  'ZQA=1\rZQB=2\r',
  '\uFEFFZQA=1\nZQB=2',
  'ZQA: value\nZQB:  spaced\nZQC:nope\nZQD : nope',
  '  ZQA  =  padded  \nZQB =x\nZQC= y',
  'ZQA\n=split',
  'ZQA=\nZQB=next',
  'ZQA=\n"on the next line"',
  `ZQA="${PEM}"\nZQB=after`,
  `ZQA='${PEM}' # note`,
  `ZQA="${PEM.replace(/\n/g, '\\n')}"`,
  'ZQA="unterminated\nZQB=2',
  "ZQA='unterminated # cut\nZQB=2",
  'ZQA=`unterminated',
  'ZQA="',
  'ZQA="a" trailing\nZQB=2',
  'ZQA="a" b "c"',
  'ZQA="say \\"hi\\""',
  'ZQA="ends in backslash\\\\"\nZQB="2"',
  'ZQA="x\\"\nZQB=2',
  'ZQA="open\\"\nstill"\nZQB=2',
  'ZQA="abc\nZQB="def"',
  'ZQA=""\nZQB=\'\'\nZQC=',
  'ZQ.A=1\nZQ-B=2\n9ZQ=3',
  'ZQ A=1\nnot a line\n=novalue\nZQB=2',
  'ZQA=1\nZQA=2',
  'ZQA=1\nZQA=',
  'ZQA=a\u2028b',
  'ZQA="q"\u2028ZQB=2',
  'ZQA=\ttabbed\t',
  "ZQA=it's fine\nZQB=a\"b\"",
  'ZQA=  "  inner spaces  "  ',
]

describe('parseEnv matches @next/env', () => {
  it.each(FIXTURES)('fixture %j', contents => {
    expect(ours(contents)).toEqual(nextNonEmpty(contents))
  })

  it('agrees on random mixes of the awkward characters', () => {
    const tokens = ['ZQA', 'ZQB', 'export ', '=', '=', ': ', ':', '"', '"', "'", '`', '\\', '\\n', '#', ' ', '\n', '\n', '\r\n', '\t', '\uFEFF', 'v', '.']
    let seed = 1
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    for (let i = 0; i < 3000; i++) {
      const contents = 'ZQA=' + Array.from({ length: random(24) }, () => tokens[random(tokens.length)]).join('')
      expect(ours(contents), JSON.stringify(contents)).toEqual(nextNonEmpty(contents))
    }
  }, 60_000)

  it('unescapes \\$ like Next when nothing would expand', () => {
    for (const contents of ['ZQA=a\\$b', 'ZQB="\\$HOME"', "ZQC='x\\${Y}'", 'ZQD=cost$', 'ZQE=a$ b', 'ZQF=\\$5\\$']) {
      expect(ours(contents), contents).toEqual(nextNonEmpty(contents))
      expect(codes(contents), contents).not.toContain('dollar')
    }
  })

  it('leaves $NAME as written, where Next would expand it, in every quote style', () => {
    const cases: [string, string][] = [
      ['ZQA=pre$ZQNONE', 'pre$ZQNONE'],
      ['ZQB="pre${ZQNONE}post"', 'pre${ZQNONE}post'],
      ["ZQC='$ZQNONE'", '$ZQNONE'],
      ['ZQD=`$2b$10$abcdefg`', '$2b$10$abcdefg'],
      ['ZQE="\\$kept$ZQNONE"', '\\$kept$ZQNONE'],
    ]
    for (const [contents, stored] of cases) {
      const key = contents.slice(0, 3)
      expect(ours(contents)[key], contents).toBe(stored)
      expect(nextLoads(contents)[key], contents).not.toBe(stored)
      expect(codes(contents), contents).toEqual(['dollar'])
    }
  })
})

describe('parseEnv reporting', () => {
  it('lists every ignored line by number, without its text', () => {
    const { entries, problems } = parseEnv('ZQA=1\njunk SECRETTEXT\n# fine\n\nexport ZQB\nZQC=2\n')
    expect(entries.map(e => [e.key, e.line])).toEqual([['ZQA', 1], ['ZQC', 6]])
    expect(problems.map(p => p.line)).toEqual([2, 5])
    expect(JSON.stringify(problems)).not.toMatch(/SECRETTEXT|ZQB|junk/)
  })

  it('counts lines through multi-line values and CRLF', () => {
    const { entries } = parseEnv(`ZQA="${PEM}"\r\n\r\nZQB=2`)
    expect(entries.map(e => e.line)).toEqual([1, 6])
  })

  it('keeps the last duplicate and names all its lines', () => {
    const { entries } = parseEnv('ZQA=first\nZQB=2\nZQA=second\nZQA=third')
    expect(entries.map(e => e.key)).toEqual(['ZQB', 'ZQA'])
    expect(entries[1]).toMatchObject({ value: 'third', line: 4 })
    expect(entries[1].warnings).toMatchObject([{ code: 'duplicate', untick: false }])
    expect(entries[1].warnings[0].message).toContain('lines 1, 3, 4')
  })

  it('reports empty values, including an empty last duplicate', () => {
    const { entries, problems } = parseEnv('ZQA=\nZQB=""\nZQC=kept\nZQC=')
    expect(entries).toEqual([])
    expect(problems).toEqual([
      { line: 1, reason: 'empty value, skipped' },
      { line: 2, reason: 'empty value, skipped' },
      { line: 4, reason: 'empty value, skipped (it also overrides line 3)' },
    ])
  })

  it('unticks an unterminated quote', () => {
    const { entries } = parseEnv('ZQA="oops')
    expect(entries[0]).toMatchObject({ value: '"oops', warnings: [{ code: 'unterminated_quote', untick: true }] })
    expect(JSON.stringify(entries[0].warnings)).not.toContain('oops')
  })

  it.each(['ZQA=abc#SECRETTEXT', 'ZQA=abc# SECRETTEXT', 'export ZQA=abc#SECRETTEXT\nZQB=2', 'ZQA=abc#', 'ZQA=abc#  \nZQB=2'])('unticks a value cut at # in %j', contents => {
    expect(ours(contents)).toEqual(nextNonEmpty(contents))
    const [entry] = parseEnv(contents).entries
    expect(entry).toMatchObject({ value: 'abc', warnings: [{ code: 'cut_at_hash', untick: true }] })
    expect(entry.warnings[0].message).not.toMatch(/abc|SECRETTEXT/)
  })

  it.each(['ZQA=abc #comment', 'ZQA=abc\t# comment', 'ZQA="abc#def"', 'ZQA="abc"#def', 'ZQA=abc\n#def'])(
    'stays silent about # in %j',
    contents => {
      expect(codes(contents)).toEqual([])
    },
  )

  it('says when a value is empty because it starts with #', () => {
    const { problems } = parseEnv('ZQA=#SECRETTEXT\nZQB= #note\nZQC=#')
    expect(problems.map(p => p.reason)).toEqual([
      'empty value, skipped: the text after = was read as a comment (quote the value if # is part of it)',
      'empty value, skipped',
      'empty value, skipped: the text after = was read as a comment (quote the value if # is part of it)',
    ])
  })

  it.each([
    'your-key-here', 'YOUR_API_KEY', 'your_secret', 'changeme', 'change-me', 'replace_with_token', 'xxx', 'XXXXXXXXXXXX',
    'sk-xxxx', 'sk-proj-xxxxxxxx', 'whsec_xxx', '<your key>', '<...>', '[your-token]', 'TODO', 'TODO: add', 'sk-...',
    '********', 'https://your-project.supabase.co',
  ])('unticks placeholder %j', value => {
    expect(parseEnv(`ZQA="${value}"`).entries[0].warnings).toMatchObject([{ code: 'placeholder', untick: true }])
  })

  it.each([
    'a8Fxxx9QpL2mZk', 'xxxR4nd0mTail', 'abcxxx', 'todolist-9f8a', 'https://abcdefgh.supabase.co', 'yourself123', 'changed-9a8b7c',
    'mysql://user:pw@host/db', '<a>b', 'ends-with-dots-abcdef123456...', 'x'.repeat(2) + 'Q',
  ])('does not flag %j', value => {
    expect(codes(`ZQA="${value}"`)).toEqual([])
  })
})

describe('environmentWarning', () => {
  const test = ['sk', 'rk', 'pk'].map(p => p + '_' + 'test_' + 'FAKE0000')
  const live = ['sk', 'rk', 'pk'].map(p => p + '_' + 'live_' + 'FAKE0000')

  it('warns for the wrong environment and unticks, without echoing the value', () => {
    for (const [values, wrong, right] of [[test, 'live', 'development'], [live, 'development', 'live']] as const) {
      for (const value of values) {
        expect(environmentWarning(value, right)).toBeNull()
        for (const environment of [wrong, 'both'] as const) {
          const warning = environmentWarning(value, environment)
          expect(warning).toMatchObject({ code: 'wrong_environment', untick: true })
          expect(warning?.message).not.toContain('FAKE')
        }
      }
    }
  })

  it('ignores anything that is not a Stripe key', () => {
    expect(environmentWarning('plain_test_value', 'live')).toBeNull()
  })
})

describe('parseEnv on a 1 MB hostile paste', () => {
  const MB = 1 << 20
  const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length))

  it.each([
    ['unterminated quotes', fill('A="x\n')],
    ['unterminated escaped quotes', fill('A="\\"x\n')],
    ['one quote, then escaped quotes', 'A="' + fill('\\"x\n')],
    ['quotes before comments', 'A="' + fill('"#')],
    ['blank lines', fill('\n') + 'x'],
    ['spaces after =', 'A=' + fill(' \n') + 'x y'],
    ['bare words', fill('export\n')],
    ['backslashes and dollars', 'A=' + fill('\\$')],
    ['placeholder lookalike', 'A=' + fill('ab-') + 'x'],
    ['one long key', fill('k')],
    ['the same key over and over', fill('A=1\n')],
    ['export chains', fill('export ')],
  ])('%s', (_name, text) => {
    // Growth, not wall-clock: 8x the input may cost about 8x, never the 64x of quadratic work. A loaded runner slows both.
    const time = (input: string) => Math.min(...[1, 2, 3].map(() => {
      const started = performance.now()
      parseEnv(input)
      return performance.now() - started
    }))
    const small = time(text.slice(0, text.length / 8))
    expect(time(text)).toBeLessThan(Math.max(small, 10) * 24)
  }, 60_000)
})

describe('limits on what is listed', () => {
  it('counts every problem and lists the first 20', () => {
    const { problems, problemCount } = parseEnv('junk line\n'.repeat(500) + 'ZQE=\n')
    expect(problemCount).toBe(501)
    expect(problems.map(p => p.line)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
  })

  it('caps the line numbers of a repeated key', () => {
    const [entry] = parseEnv('ZQA=1\n'.repeat(1000)).entries
    expect(entry.warnings[0].message).toBe(`ZQA is set on lines ${Array.from({ length: 20 }, (_, i) => i + 1).join(', ')} and 980 more; line 1000 is used`)
    expect(parseEnv('ZQA=1\n'.repeat(30) + 'ZQA=').problems[0].reason).toContain('and 10 more)')
  })
})

describe('decodeEnvFile', () => {
  const text = 'A=caf\u00e9 \u{1F511}\n'
  const utf16 = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])

  it('reads UTF-8 with or without a mark, and UTF-16 with one', () => {
    for (const bytes of [Buffer.from(text), Buffer.from('\ufeff' + text), utf16(text), Buffer.from(utf16(text)).swap16()]) {
      expect(decodeEnvFile(new Uint8Array(bytes))).toBe(text)
    }
  })

  it('refuses anything else instead of guessing', () => {
    for (const bytes of [
      Buffer.from('A=caf\u00e9', 'latin1'),        // a Windows legacy code page
      Buffer.from('A=1', 'utf16le'),              // UTF-16 with no mark
      utf16('A=1').subarray(0, 7),                // cut in half
      utf16('A=\ud800'),                          // half a character
      Buffer.from([0x41, 0x3d, 0x00]),
    ]) expect(decodeEnvFile(new Uint8Array(bytes))).toBeNull()
  })
})

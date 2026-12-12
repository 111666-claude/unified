/**
 * @import {Node} from 'unist'
 * @import {Chunk, StreamStats} from 'unified'
 */

import assert from 'node:assert/strict'
import {Readable, Writable} from 'node:stream'
import test from 'node:test'
import {
  StreamSession,
  createStream,
  createStreamSession,
  processStream,
  streamProcess,
  streamProcessSync,
  unified
} from 'unified'

/**
 * Fixed acceptance sample.
 *
 * It deliberately combines:
 *
 * *   plain ASCII (`ASCII alpha 123!`),
 * *   cross-chunk UTF-8: 3-byte CJK (`中文`), 3-byte kana (`こんにちは`)
 *     and 4-byte emoji (`😀🎉`),
 * *   a half tag split at a cut (`<strong` / `>half-tag`),
 * *   and three designated cut points (see {@linkcode CUTS}).
 */
const SAMPLE = [
  'ASCII alpha 123! ',
  '跨块UTF-8中文',
  'こんにちは',
  '😀🎉',
  ' before <strong>half-tag',
  '</strong> after <em>x</em> αβγ ',
  'end.'
].join('')

const SAMPLE_BYTES = Buffer.from(SAMPLE, 'utf8')

// Cut 1: inside the ASCII prefix.
const CUT_ASCII = 7

// Cut 2: after the lead byte and one continuation byte of `中` (E4 B8 AD),
// i.e. a split 3-byte UTF-8 sequence.
const CJK_START = Buffer.byteLength(
  SAMPLE.slice(0, SAMPLE.indexOf('中')),
  'utf8'
)
const CUT_UTF8 = CJK_START + 2

// Cut 3: right after `<stro`, leaving the half tag `<stro` pending.
const TAG_START = Buffer.byteLength(
  SAMPLE.slice(0, SAMPLE.indexOf('<strong>')),
  'utf8'
)
const CUT_TAG = TAG_START + '<stro'.length

/**
 * The three fixed cut points required by the task.
 *
 * @type {Array<number>}
 */
const CUTS = [CUT_ASCII, CUT_UTF8, CUT_TAG]

/**
 * Build exactly `size` UTF-8 bytes of dense, tag-heavy ASCII text.
 *
 * @param {number} size
 * @returns {string}
 */
function buildDenseDocument(size) {
  const pattern = '<a href="#density">dense-text-0123456789</a> '
  let document = ''
  while (Buffer.byteLength(document, 'utf8') < size) {
    document += pattern
  }

  return Buffer.from(document, 'utf8').subarray(0, size).toString('utf8')
}

/**
 * Identity parser: the whole document becomes one text node.
 *
 * @param {string} document
 * @returns {Node}
 */
function identityParser(document) {
  return /** @type {Node} */ ({
    type: 'root',
    children: [{type: 'text', value: document}]
  })
}

/**
 * A unist root whose first child carries the document text.
 *
 * @typedef {Node & {children: Array<{value?: string}>}} TextRoot
 */

/**
 * Identity compiler: return the text node value.
 *
 * @param {Node} tree
 * @returns {string}
 */
function identityCompiler(tree) {
  const root = /** @type {TextRoot} */ (/** @type {unknown} */ (tree))
  return root.children[0]?.value ?? ''
}

/**
 * @returns {ReturnType<typeof unified>}
 */
function makeProcessor() {
  const processor = unified()
  processor.parser = identityParser
  processor.compiler = identityCompiler
  return processor
}

/**
 * Split a buffer into chunks at the given offsets.
 *
 * @param {Buffer} buffer
 * @param {Array<number>} cuts
 * @returns {Array<Buffer>}
 */
function splitAtCuts(buffer, cuts) {
  /** @type {Array<Buffer>} */
  const chunks = []
  let start = 0
  for (const cut of cuts) {
    chunks.push(buffer.subarray(start, cut))
    start = cut
  }

  chunks.push(buffer.subarray(start))
  return chunks
}

/**
 * Deterministic pseudo-random generator (Park–Miller LCG).
 *
 * @param {number} seed
 * @returns {() => number}
 */
function random(seed) {
  let state = ((seed % 2_147_483_647) + 2_147_483_647) % 2_147_483_647
  if (state === 0) state = 1
  return function () {
    state = (state * 16_807) % 2_147_483_647
    return (state - 1) / 2_147_483_646
  }
}

/**
 * Error carrying a unist-style position.
 *
 * @typedef {Error & {position?: import('unist').Position}} PositionedError
 */

/**
 * Run a thunk and return the error it throws.
 *
 * @param {() => unknown} run
 * @returns {PositionedError}
 */
function captureError(run) {
  try {
    run()
  } catch (error) {
    return /** @type {PositionedError} */ (error)
  }

  assert.fail('Expected the function to throw')
}

test('streaming entry is exported alongside the original entry', function () {
  assert.equal(typeof unified, 'function')
  assert.equal(typeof unified().processSync, 'function')
  assert.equal(typeof StreamSession, 'function')
  assert.equal(typeof createStreamSession, 'function')
  assert.equal(typeof streamProcess, 'function')
  assert.equal(typeof streamProcessSync, 'function')
  assert.equal(typeof createStream, 'function')

  const session = createStreamSession(makeProcessor())
  assert.ok(session instanceof StreamSession)
})

test('the fixed sample survives each of the three fixed cuts', function () {
  for (const [index, cut] of CUTS.entries()) {
    assert.ok(
      cut > 0 && cut < SAMPLE_BYTES.length,
      `cut ${index} is inside the sample`
    )

    const processor = makeProcessor()
    const expected = processor.processSync(SAMPLE)

    const session = new StreamSession(processor)
    session.write(SAMPLE_BYTES.subarray(0, cut))
    session.write(SAMPLE_BYTES.subarray(cut))
    const actual = session.end()

    assert.equal(
      actual.value,
      expected.value,
      `byte cut #${index + 1} at offset ${cut} equals processSync`
    )
    assert.equal(actual.value, SAMPLE)
    assert.equal(session.status, 'ended')
  }

  // All three cuts applied together (four chunks).
  const processor = makeProcessor()
  const session = createStreamSession(processor)
  let start = 0
  for (const cut of CUTS) {
    session.write(SAMPLE_BYTES.subarray(start, cut))
    start = cut
  }

  session.write(SAMPLE_BYTES.subarray(start))
  assert.equal(session.end().value, processor.processSync(SAMPLE).value)

  // The same three logical cuts expressed as string boundaries.
  const stringCuts = [
    7,
    SAMPLE.indexOf('跨'),
    SAMPLE.indexOf('<strong>') + '<stro'.length
  ]
  for (const cut of stringCuts) {
    const result = streamProcessSync(makeProcessor(), [
      SAMPLE.slice(0, cut),
      SAMPLE.slice(cut)
    ])
    assert.equal(result.value, SAMPLE, `string cut at ${cut}`)
  }
})

test('every byte boundary and every string boundary is equivalent', function () {
  const processor = makeProcessor()
  const expected = processor.processSync(SAMPLE).value

  for (let offset = 1; offset < SAMPLE_BYTES.length; offset++) {
    const result = streamProcessSync(processor, [
      SAMPLE_BYTES.subarray(0, offset),
      SAMPLE_BYTES.subarray(offset)
    ])
    assert.equal(result.value, expected, `byte boundary ${offset}`)
  }

  for (let offset = 1; offset < SAMPLE.length; offset++) {
    const result = streamProcessSync(processor, [
      SAMPLE.slice(0, offset),
      SAMPLE.slice(offset)
    ])
    assert.equal(result.value, expected, `string boundary ${offset}`)
  }
})

test('randomized chunk sizes and counts stay equivalent', function () {
  const processor = makeProcessor()
  const expected = processor.processSync(SAMPLE).value
  const random_ = random(426)

  for (let iteration = 0; iteration < 200; iteration++) {
    /** @type {Array<Buffer>} */
    const chunks = []
    let offset = 0
    while (offset < SAMPLE_BYTES.length) {
      const size = 1 + Math.floor(random_() * 47)
      const end = Math.min(SAMPLE_BYTES.length, offset + size)
      chunks.push(SAMPLE_BYTES.subarray(offset, end))
      offset = end
    }

    const result = streamProcessSync(processor, chunks)
    assert.equal(result.value, expected, `random split ${iteration}`)
  }
})

test('64KiB dense text in 128-byte chunks keeps the pending buffer <= 4KiB', function () {
  const document = buildDenseDocument(64 * 1024)
  assert.equal(Buffer.byteLength(document, 'utf8'), 65_536)

  const bytes = Buffer.from(document, 'utf8')
  const processor = makeProcessor()
  const session = new StreamSession(processor, {maxPendingBytes: 4096})

  /** @type {Array<number>} */
  const observed = []
  /** @param {StreamStats} stats */
  session.onStats = (stats) => observed.push(stats.pendingBytes)

  let maxPending = 0
  let chunkCount = 0
  for (let offset = 0; offset < bytes.length; offset += 128) {
    session.write(bytes.subarray(offset, offset + 128))
    chunkCount++
    maxPending = Math.max(maxPending, session.pendingBytes)
    assert.ok(
      session.pendingBytes <= 4096,
      `pending buffer ${session.pendingBytes} exceeds 4096 after chunk ${chunkCount}`
    )
  }

  assert.equal(chunkCount, 512)
  assert.equal(session.chunksWritten, 512)
  assert.ok(maxPending <= 4096)
  assert.ok(session.highWaterMarkBytes <= 4096)
  assert.ok(Math.max(...observed) <= 4096)
  assert.equal(session.maxPendingBytes, 4096)

  const file = session.end()
  assert.equal(file.value, document)
  assert.equal(file.value, processor.processSync(document).value)
})

test('the buffer bound holds for an over-long half tag and never loses data', function () {
  // A 10 KiB run inside an unclosed tag, cut into 128-byte chunks.
  const document = '<' + 'a'.repeat(10 * 1024) + '>tail'
  const bytes = Buffer.from(document, 'utf8')
  const session = new StreamSession(makeProcessor(), {maxPendingBytes: 4096})

  for (let offset = 0; offset < bytes.length; offset += 128) {
    session.write(bytes.subarray(offset, offset + 128))
    assert.ok(session.pendingBytes <= 4096)
  }

  assert.ok(session.overflowCount >= 1)
  const file = session.end()
  assert.equal(file.value, document)
  assert.equal(file.value, makeProcessor().processSync(document).value)
})

test('a small configured bound still yields identical output', function () {
  const processor = makeProcessor()
  const expected = processor.processSync(SAMPLE).value
  const session = new StreamSession(processor, {maxPendingBytes: 64})

  for (const chunk of splitAtCuts(SAMPLE_BYTES, CUTS)) {
    session.write(chunk)
    assert.ok(session.pendingBytes <= 64 + 3)
  }

  assert.equal(session.end().value, expected)
})

test('tag framing can be disabled without changing the result', function () {
  const processor = makeProcessor()
  const session = new StreamSession(processor, {tagFraming: false})
  for (const chunk of splitAtCuts(SAMPLE_BYTES, CUTS)) session.write(chunk)
  assert.equal(session.end().value, processor.processSync(SAMPLE).value)
})

test('parse failure preserves the first error position', async function () {
  const marker = '@@FIRST_ERR@@'
  const second = '@@SECOND_ERR@@'
  const badDocument =
    'line one with ' + marker + ' and ' + second + '\nline two ' + marker

  /**
   * Parser that reports the first marker with a unist-style position.
   *
   * @param {string} document
   * @returns {Node}
   */
  const positionParser = function (document) {
    const index = document.indexOf(marker)
    if (index !== -1) {
      const lineStart = document.lastIndexOf('\n', index - 1) + 1
      const line = document.slice(0, index).split('\n').length
      const column = index - lineStart + 1
      const error = /** @type {PositionedError} */ (
        new Error('Unexpected token `' + marker + '`')
      )
      error.position = {
        start: {line, column, offset: index},
        end: {
          line,
          column: column + marker.length,
          offset: index + marker.length
        }
      }
      throw error
    }

    return /** @type {Node} */ ({type: 'root', children: []})
  }

  const processor = unified()
  processor.parser = positionParser
  processor.compiler = identityCompiler

  const expectedError = captureError(() => processor.processSync(badDocument))
  assert.ok(expectedError.message.includes(marker))

  // Synchronous session, chunks cut around the first marker.
  const badBytes = Buffer.from(badDocument, 'utf8')
  const markerOffset = badDocument.indexOf(marker)
  const cuts = [
    markerOffset - 3,
    markerOffset + 4,
    markerOffset + marker.length + 7
  ]
  const session = new StreamSession(processor)
  for (const chunk of splitAtCuts(badBytes, cuts)) session.write(chunk)

  const streamError = captureError(() => session.end())

  assert.equal(streamError.message, expectedError.message)
  assert.deepEqual(streamError.position, expectedError.position)
  assert.equal(session.status, 'failed')

  // Functional synchronous entry reports the same position.
  assert.throws(
    () => streamProcessSync(processor, splitAtCuts(badBytes, cuts)),
    (error) =>
      JSON.stringify(/** @type {PositionedError} */ (error).position) ===
      JSON.stringify(expectedError.position)
  )

  // Asynchronous session rejects with the same position.
  const asyncSession = new StreamSession(processor)
  for (const chunk of splitAtCuts(badBytes, cuts)) asyncSession.write(chunk)
  await assert.rejects(
    () => asyncSession.endAsync(),
    (error) => {
      const actual = /** @type {PositionedError} */ (error)
      return (
        actual.message === expectedError.message &&
        JSON.stringify(actual.position) ===
          JSON.stringify(expectedError.position)
      )
    }
  )
  assert.equal(asyncSession.status, 'failed')
})

test('a failure does not prevent later independent documents', function () {
  const marker = '@@FAIL@@'
  const badDocument = 'broken ' + marker + ' document'

  /**
   * @param {string} document
   * @returns {Node}
   */
  const parser = function (document) {
    if (document.includes(marker)) {
      throw new Error('parse failed at ' + document.indexOf(marker))
    }

    return identityParser(document)
  }

  const processor = unified()
  processor.parser = parser
  processor.compiler = identityCompiler

  // First document fails through a session, split inside the marker.
  const badBytes = Buffer.from(badDocument, 'utf8')
  const failing = new StreamSession(processor)
  failing.write(badBytes.subarray(0, 'broken @'.length))
  failing.write(badBytes.subarray('broken @'.length))
  assert.throws(() => failing.end(), /parse failed at 7/)
  assert.equal(failing.status, 'failed')

  // The same processor processes an independent document via a new session.
  const goodBytes = Buffer.from(SAMPLE, 'utf8')
  const recovery = new StreamSession(processor)
  for (const chunk of splitAtCuts(goodBytes, CUTS)) recovery.write(chunk)
  assert.equal(recovery.end().value, processor.processSync(SAMPLE).value)

  // And through the one-shot functional entry repeatedly.
  const again = streamProcessSync(processor, [
    goodBytes.subarray(0, 64),
    goodBytes.subarray(64)
  ])
  assert.equal(again.value, SAMPLE)

  // The original whole-input entry keeps working after the failure.
  assert.equal(processor.processSync(SAMPLE).value, SAMPLE)
})

test('all consumption styles produce the same result', async function () {
  const processor = makeProcessor()
  const expected = SAMPLE

  // Array of string chunks.
  assert.equal(
    streamProcessSync(processor, [SAMPLE.slice(0, 20), SAMPLE.slice(20)]).value,
    expected
  )

  // Sync iterable (generator).
  const syncIterable = {
    *[Symbol.iterator]() {
      for (let index = 0; index < SAMPLE_BYTES.length; index += 31) {
        yield SAMPLE_BYTES.subarray(index, index + 31)
      }
    }
  }
  assert.equal(streamProcessSync(processor, syncIterable).value, expected)

  // Sync iterable consumed through the asynchronous entry.
  const syncIterableAsync = {
    *[Symbol.iterator]() {
      for (let index = 0; index < SAMPLE_BYTES.length; index += 19) {
        yield SAMPLE_BYTES.subarray(index, index + 19)
      }
    }
  }
  const syncAsyncResult = await streamProcess(processor, syncIterableAsync)
  assert.equal(syncAsyncResult.value, expected)

  // Async iterable (generator).
  const asyncIterable = {
    async *[Symbol.asyncIterator]() {
      for (let index = 0; index < SAMPLE.length; index += 17) {
        yield SAMPLE.slice(index, index + 17)
      }
    }
  }
  const asyncResult = await streamProcess(processor, asyncIterable)
  assert.equal(asyncResult.value, expected)

  // Node readable stream of byte chunks.
  const readable = Readable.from(
    splitAtCuts(SAMPLE_BYTES, CUTS).map((chunk) => Buffer.from(chunk))
  )
  const readableResult = await streamProcess(processor, readable)
  assert.equal(readableResult.value, expected)

  // Processor method: push session.
  const session = processor.processStream({maxPendingBytes: 1024})
  assert.ok(session instanceof StreamSession)
  session.write(SAMPLE_BYTES)
  assert.equal(session.end().value, expected)

  // Processor method: source promise.
  const methodResult = await processor.processStream(
    splitAtCuts(SAMPLE_BYTES, CUTS)
  )
  assert.equal(methodResult.value, expected)

  // Processor method: synchronous source entry.
  assert.equal(processor.processStreamSync(SAMPLE_BYTES).value, expected)

  // Standalone `processStream` alias is processor-first.
  const aliasResult = await processStream(processor, SAMPLE_BYTES)
  assert.equal(aliasResult.value, expected)
})

test('the stream-like handle pipes output and reports errors', async function (t) {
  const processor = makeProcessor()
  /** @type {Array<string>} */
  const chunks = []
  const destination = new Writable({
    /**
     * @param {Buffer | string} chunk
     * @param {string} encoding
     * @param {() => void} callback
     */
    write(chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk).toString('utf8'))
      callback()
    }
  })

  const handle = createStream(processor)
  handle.pipe(destination)
  handle.write('alpha ')
  handle.write('<b>beta</b> ')
  handle.end('γδ 😀')

  await new Promise((resolve) => {
    destination.on('finish', resolve)
  })
  assert.equal(chunks.join(''), 'alpha <b>beta</b> γδ 😀')

  // Error event path with a throwing parser.
  const failing = unified()
  failing.parser = function () {
    const error = /** @type {PositionedError} */ (new Error('stream-boom'))
    error.position = {
      start: {line: 1, column: 2, offset: 1},
      end: {line: 1, column: 3, offset: 2}
    }
    throw error
  }

  failing.compiler = identityCompiler

  const errorHandle = createStream(failing)
  /** @type {Array<PositionedError>} */
  const errors = []
  errorHandle.on(
    'error',
    /**
     * @param {unknown} error
     */
    (error) => {
      errors.push(/** @type {PositionedError} */ (error))
    }
  )
  errorHandle.write('abc')
  errorHandle.end()

  await t.test('error is emitted with its position', async function () {
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    assert.equal(errors.length, 1)
    assert.equal(errors[0].message, 'stream-boom')
    assert.deepEqual(errors[0].position, {
      start: {line: 1, column: 2, offset: 1},
      end: {line: 1, column: 3, offset: 2}
    })
  })

  // Callback style on end.
  const callbackHandle = createStream(makeProcessor())
  const result = await new Promise(
    /**
     * @param {(value: import('vfile').VFile | undefined) => void} resolve
     * @param {(reason?: unknown) => void} reject
     */
    (resolve, reject) => {
      callbackHandle.end(
        SAMPLE,
        /**
         * @param {Error | undefined} error
         * @param {import('vfile').VFile | undefined} file
         */
        (error, file) => {
          if (error) reject(error)
          else resolve(file)
        }
      )
    }
  )
  assert.equal(result?.value, SAMPLE)
})

test('session validation and lifecycle', function () {
  const processor = makeProcessor()

  assert.throws(
    () => new StreamSession(processor, {maxPendingBytes: 0}),
    /positive integer/
  )
  assert.throws(
    () => new StreamSession(processor, {maxPendingBytes: 1.5}),
    /positive integer/
  )

  const session = new StreamSession(processor)
  assert.equal(session.pendingBytes, 0)
  assert.equal(session.bufferedBytes, 0)
  assert.deepEqual(session.stats().status, 'open')

  // Nullish chunks are no-ops.
  assert.equal(session.write(null), session)
  assert.equal(session.write(undefined), session)

  // @ts-expect-error: intentionally pass an invalid chunk type at runtime.
  assert.throws(() => session.write(42), /string or Uint8Array/)

  session.write('abc')
  const file = session.end()
  assert.equal(file.value, 'abc')
  assert.equal(session.status, 'ended')

  assert.throws(() => session.write('d'), /after `end`/)
  assert.throws(() => session.finalizeDocument(), /twice/)
  assert.throws(() => session.end(), /twice/)
})

test('optional file context preserves processor file metadata', function () {
  const processor = unified()
  processor.parser = identityParser
  processor.compiler = function (tree, file) {
    return (file.path ?? 'no-path') + '::' + identityCompiler(tree)
  }

  const sample = 'file-context <x>y</x>'
  const session = new StreamSession(processor, {
    file: {path: '/docs/stream.md'}
  })
  session.write(Buffer.from(sample, 'utf8'))
  const streamed = session.end()

  const expected = processor.processSync({
    path: '/docs/stream.md',
    value: sample
  })

  assert.equal(streamed.value, expected.value)
  assert.equal(streamed.value, '/docs/stream.md::' + sample)
})

test('Processor#processStream accepts a Uint8Array source directly', async function () {
  const processor = makeProcessor()
  const file = await processor.processStream(SAMPLE_BYTES)
  assert.equal(file.value, SAMPLE)
})

test('stream session accepts string file context', function () {
  const processor = makeProcessor()
  const session = new StreamSession(processor, {file: '/ignored/value'})
  session.write(SAMPLE_BYTES)
  assert.equal(session.end().value, SAMPLE)
})

test('push alias and end/endAsync with a final chunk argument', async function () {
  const processor = makeProcessor()

  const chained = new StreamSession(processor)
  assert.equal(chained.push('hello '), chained)
  assert.equal(chained.end('world').value, 'hello world')

  const asyncSession = new StreamSession(processor)
  const file = await asyncSession.endAsync('async-final')
  assert.equal(file.value, 'async-final')
})

test('byte chunks accept UTF-8 encoding labels and other encodings', function () {
  const sample = 'café 中文 😀'
  const bytes = Buffer.from(sample, 'utf8')
  const encodings = [
    'utf8',
    // The hyphenated label is accepted for caller convenience.
    // eslint-disable-next-line unicorn/text-encoding-identifier-case
    'utf-8',
    'unicode-1-1-utf-8'
  ]

  for (const encoding of encodings) {
    const session = new StreamSession(makeProcessor())
    session.write(bytes, encoding)
    assert.equal(session.end().value, sample, encoding)
  }

  const latin1 = Buffer.from('café', 'latin1')
  const session = new StreamSession(makeProcessor())
  session.write(latin1, 'latin1')
  assert.equal(session.end().value, 'café')
})

test('the incremental UTF-8 decoder tolerates malformed and truncated bytes', function () {
  const processor = makeProcessor()

  // Invalid lead byte is replaced and resynchronizes.
  const invalidLead = new StreamSession(processor)
  invalidLead.write(Buffer.from([0xff, 0x41]))
  assert.equal(invalidLead.end().value, '�A')

  // A lead followed by a non-continuation byte is invalid.
  const invalidSequence = new StreamSession(processor)
  invalidSequence.write(Buffer.from([0xc3, 0x28]))
  assert.equal(invalidSequence.end().value, '�')

  // An overlong sequence completed across chunks is rejected.
  const overlong = new StreamSession(processor)
  overlong.write(Buffer.from([0xc0]))
  overlong.write(Buffer.from([0x80, 0x42]))
  assert.equal(overlong.end().value, '�B')

  // A sequence truncated at the very end is flushed as replacement.
  const truncated = new StreamSession(processor)
  truncated.write(Buffer.from([0xe4, 0xb8]))
  assert.equal(truncated.end().value, '�')
})

test('stream handle exposes the emitter surface and write/end callbacks', async function () {
  const processor = makeProcessor()
  const handle = createStream(processor)

  /** @type {Array<unknown>} */
  const seen = []
  /** @param {unknown} chunk */
  const onData = (chunk) => {
    seen.push(chunk)
  }

  handle.on('data', onData)
  // The same listener reference is deduplicated by the emitter Set.
  handle.addListener('data', onData)
  assert.equal(handle.listenerCount('data'), 1)

  let onceCount = 0
  handle.once('tick', () => {
    onceCount += 1
  })
  assert.equal(handle.listenerCount('tick'), 1)
  handle.emit('tick')
  handle.emit('tick')
  assert.equal(onceCount, 1)
  assert.equal(handle.listenerCount('tick'), 0)
  assert.equal(handle.emit('missing'), false)

  handle.removeListener('data', onData)
  assert.equal(handle.listenerCount('data'), 0)
  handle.off('data', onData) // Removing an absent listener is a no-op.

  const writeResult = await new Promise(
    /**
     * @param {(error: unknown) => void} resolve
     */
    (resolve) => {
      handle.write('abc', (error) => resolve(error))
    }
  )
  assert.equal(writeResult, undefined)
  assert.equal(
    handle.write('def', 'utf8', () => {}),
    true
  )
  assert.equal(handle.write(), true) // No chunk and no callback.

  /** @type {Array<Error>} */
  const writeErrors = []
  handle.on('error', (error) => writeErrors.push(/** @type {Error} */ (error)))

  const badWriteError = await new Promise(
    /**
     * @param {(error: unknown) => void} resolve
     */
    (resolve) => {
      // @ts-expect-error: intentionally pass an invalid chunk type.
      handle.write(42, (error) => resolve(error))
    }
  )
  assert.ok(badWriteError instanceof TypeError)
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  assert.equal(writeErrors.length, 1)

  // `end(chunk, callback)` writes the final chunk and finishes.
  const ended = await new Promise(
    /**
     * @param {(file: unknown) => void} resolve
     * @param {(error: unknown) => void} reject
     */
    (resolve, reject) => {
      handle.end('ghi', (error, file) =>
        error ? reject(error) : resolve(file)
      )
    }
  )
  assert.equal(/** @type {{value?: string}} */ (ended).value, 'abcdefghi')
  assert.equal(seen.length, 0) // Data listeners were removed before ending.

  // A second `end` is a no-op; writes after `end` throw.
  assert.equal(handle.end(), handle)
  assert.throws(() => handle.write('z'), /after `end`/)

  // `end(callback)` with the callback as the first argument on a fresh handle.
  const callbackOnly = createStream(makeProcessor())
  const callbackFile = await new Promise(
    /**
     * @param {(file: unknown) => void} resolve
     * @param {(error: unknown) => void} reject
     */
    (resolve, reject) => {
      callbackOnly.end((error, file) => (error ? reject(error) : resolve(file)))
    }
  )
  assert.equal(/** @type {{value?: string}} */ (callbackFile).value, '')

  // `end(chunk, encoding, callback)` accepts an explicit encoding label.
  const encoded = createStream(makeProcessor())
  const encodedFile = await new Promise(
    /**
     * @param {(file: unknown) => void} resolve
     * @param {(error: unknown) => void} reject
     */
    (resolve, reject) => {
      encoded.end('café', 'utf8', (error, file) =>
        error ? reject(error) : resolve(file)
      )
    }
  )
  assert.equal(/** @type {{value?: string}} */ (encodedFile).value, 'café')

  // An invalid final chunk routes through the error event and callback.
  const finalBad = createStream(makeProcessor())
  /** @type {Array<Error>} */
  const finalErrors = []
  finalBad.on('error', (error) =>
    finalErrors.push(/** @type {Error} */ (error))
  )
  const finalBadCallback = await new Promise(
    /**
     * @param {(error: unknown) => void} resolve
     */
    (resolve) => {
      // @ts-expect-error: intentionally pass an invalid final chunk type.
      finalBad.end(42, (error) => resolve(error))
    }
  )
  assert.ok(finalBadCallback instanceof TypeError)
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  assert.equal(finalErrors.length, 1)
})

test('stream handle forwards warnings, transformer errors, and pipe failures', async function () {
  // Non-fatal file messages are emitted as `warning`.
  const warned = unified()
  warned.parser = /** @type {import('unified').Parser} */ (
    /**
     * @param {string} document
     * @param {import('vfile').VFile} file
     */
    function (document, file) {
      file.message('a non-fatal warning')
      return identityParser(document)
    }
  )
  warned.compiler = identityCompiler

  const warnHandle = createStream(warned)
  /** @type {Array<unknown>} */
  const warnings = []
  warnHandle.on('warning', (message) => warnings.push(message))
  await new Promise((resolve, reject) => {
    warnHandle.end('warn me', (error) =>
      error ? reject(error) : resolve(undefined)
    )
  })
  assert.equal(warnings.length, 1)
  assert.match(
    String(
      /** @type {{message?: string}} */ (warnings[0]).message ?? warnings[0]
    ),
    /non-fatal warning/
  )

  // A transformer error reaches the end callback and the error event.
  const broken = makeProcessor()
  broken.use(function () {
    return function () {
      return new Error('transformer-boom')
    }
  })

  const errorHandle = createStream(broken)
  /** @type {Array<Error>} */
  const errors = []
  errorHandle.on('error', (error) => errors.push(/** @type {Error} */ (error)))
  const callbackError = await new Promise(
    /**
     * @param {(error: unknown) => void} resolve
     */
    (resolve) => {
      errorHandle.end('doc', (error) => resolve(error))
    }
  )
  assert.match(
    String(/** @type {Error} */ (callbackError).message),
    /transformer-boom/
  )
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /transformer-boom/)

  // Piping a handle whose parser throws forwards the error and cleans up.
  const failing = unified()
  failing.parser = function () {
    throw new Error('pipe-parse-boom')
  }

  failing.compiler = identityCompiler

  const sink = new Writable({
    /**
     * @param {Buffer | string} chunk
     * @param {string} encoding
     * @param {() => void} callback
     */
    write(chunk, encoding, callback) {
      callback()
    }
  })
  /** @type {Array<Error>} */
  const pipeErrors = []
  const pipeHandle = createStream(failing)
  pipeHandle.on('error', (error) =>
    pipeErrors.push(/** @type {Error} */ (error))
  )
  pipeHandle.pipe(sink)
  pipeHandle.write('abc')
  pipeHandle.end()
  await new Promise((resolve) => {
    setTimeout(resolve, 20)
  })
  assert.equal(pipeErrors.length, 1)
  assert.match(pipeErrors[0].message, /pipe-parse-boom/)

  // A parser that throws synchronously also reaches the `end` callback.
  const syncThrowHandle = createStream(failing)
  /** @type {Array<Error>} */
  const syncThrowErrors = []
  syncThrowHandle.on('error', (error) =>
    syncThrowErrors.push(/** @type {Error} */ (error))
  )
  const syncThrowCallbackError = await new Promise(
    /**
     * @param {(error: unknown) => void} resolve
     */
    (resolve) => {
      syncThrowHandle.end('abc', (error) => resolve(error))
    }
  )
  assert.match(
    String(/** @type {Error} */ (syncThrowCallbackError).message),
    /pipe-parse-boom/
  )
  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  assert.equal(syncThrowErrors.length, 1)
})

test('pipe works with minimal destinations and `end: false`', async function () {
  const processor = makeProcessor()
  /** @type {{writes: Array<string>, write: (chunk: string) => void}} */
  const destination = {
    writes: [],
    /** @param {string} chunk */
    write(chunk) {
      this.writes.push(chunk)
    }
  }

  const handle = createStream(processor)
  handle.pipe(destination, {end: false})
  handle.write('one ')
  handle.end('two')

  await new Promise((resolve) => {
    setTimeout(resolve, 10)
  })
  assert.deepEqual(destination.writes, ['one two'])
})

test('streamProcess consumes event emitters and rejects invalid sources', async function () {
  const processor = makeProcessor()

  // A Node-style event emitter without an iterable protocol.
  const emitterSource = {
    /**
     * @param {string} event
     * @param {(chunk?: Chunk) => void} listener
     * @returns {typeof emitterSource}
     */
    on(event, listener) {
      if (event === 'data') {
        queueMicrotask(() => listener(Buffer.from('emitter ')))
        queueMicrotask(() => listener(Buffer.from('source')))
      } else if (event === 'end') {
        queueMicrotask(() => listener())
      }

      return this
    }
  }

  const file = await streamProcess(processor, emitterSource)
  assert.equal(file.value, 'emitter source')

  // An emitter that reports an error rejects the consumption promise.
  const errorEmitter = {
    /**
     * @param {string} event
     * @param {(error?: Error) => void} listener
     * @returns {typeof errorEmitter}
     */
    on(event, listener) {
      if (event === 'error') {
        queueMicrotask(() => listener(new Error('emitter-fail')))
      }

      return this
    }
  }
  await assert.rejects(
    () => streamProcess(processor, errorEmitter),
    /emitter-fail/
  )

  // A null source assembles and processes an empty document.
  const empty = await streamProcess(
    processor,
    // @ts-expect-error: null is not a declared chunk source.
    null
  )
  assert.equal(empty.value, '')

  // Nullish sources are also empty documents for the synchronous consumer.
  assert.equal(
    streamProcessSync(
      processor,
      // @ts-expect-error: null is not a declared chunk source.
      null
    ).value,
    ''
  )
  assert.equal(
    streamProcessSync(
      processor,
      // @ts-expect-error: undefined is not a declared chunk source.
      undefined
    ).value,
    ''
  )

  // The async consumer rejects non-chunk sources.
  await assert.rejects(
    () =>
      streamProcess(
        processor,
        // @ts-expect-error: a number is not a chunk source.
        42
      ),
    /Expected an array, iterable, async iterable, or readable stream/
  )

  // The synchronous consumer throws for non-iterable sources.
  assert.throws(
    () =>
      streamProcessSync(
        processor,
        // @ts-expect-error: a number is not a chunk source.
        42
      ),
    /Expected an array or iterable of chunks/
  )
})

#!/usr/bin/env node
/**
 * Bounded streaming entry — acceptance gate for task uid426.
 *
 * Run:
 *
 *   node script/stream-check.js
 *
 * It verifies the two mandatory gates from the task statement:
 *
 * 1. Functional correctness & compatibility: the fixed sample (ASCII,
 *    cross-block UTF-8, a half tag, three fixed cut points) and every byte
 *    boundary are equivalent to `processor.processSync`, including the first
 *    parse-error position; a failed document does not block later documents.
 * 2. Bounded runtime quality: a fixed 64 KiB high-density document fed in
 *    128-byte chunks never keeps more than 4 KiB in the uncommitted buffer.
 *
 * Exits `0` when every check passes and `1` otherwise.
 */

import assert from 'node:assert/strict'
import process from 'node:process'
import {StreamSession, unified} from '../index.js'

const KIB = 1024
const INPUT_BYTES = 64 * KIB
const CHUNK_BYTES = 128
const MAX_PENDING_BYTES = 4 * KIB

let failures = 0
let checks = 0

/**
 * @param {string} name
 * @param {() => void} run
 * @returns {void}
 */
function check(name, run) {
  checks++
  try {
    run()
    console.log('  ✓ ' + name)
  } catch (error) {
    failures++
    console.error('  ✗ ' + name)
    console.error(
      '    ' + (error instanceof Error ? error.stack : String(error))
    )
  }
}

/**
 * @param {string} document
 * @returns {import('unist').Node}
 */
function parser(document) {
  return /** @type {import('unist').Node} */ ({
    type: 'root',
    children: [{type: 'text', value: document}]
  })
}

/**
 * A unist root whose first child carries the document text.
 *
 * @typedef {import('unist').Node & {children: Array<{value?: string}>}} TextRoot
 */

/**
 * @param {import('unist').Node} tree
 * @returns {string}
 */
function compiler(tree) {
  const root = /** @type {TextRoot} */ (/** @type {unknown} */ (tree))
  return root.children[0]?.value ?? ''
}

function makeProcessor() {
  const processor = unified()
  processor.parser = parser
  processor.compiler = compiler
  return processor
}

const sample = [
  'ASCII alpha 123! ',
  '跨块UTF-8中文',
  'こんにちは',
  '😀🎉',
  ' before <strong>half-tag',
  '</strong> after <em>x</em> αβγ ',
  'end.'
].join('')

const sampleBytes = Buffer.from(sample, 'utf8')

const cutAscii = 7
const cutUtf8 =
  Buffer.byteLength(sample.slice(0, sample.indexOf('中')), 'utf8') + 2 // Split the 3-byte sequence of `中` after lead + one continuation
const cutTag =
  Buffer.byteLength(sample.slice(0, sample.indexOf('<strong>')), 'utf8') +
  '<stro'.length // Leave the half tag `<stro` pending

const cuts = [
  {name: 'ASCII region', offset: cutAscii},
  {name: 'mid UTF-8 sequence', offset: cutUtf8},
  {name: 'inside half tag `<stro`', offset: cutTag}
]

console.log('Gate 1: functional correctness and compatibility')

for (const cut of cuts) {
  check(`fixed cut — ${cut.name} at byte ${cut.offset}`, () => {
    const processor = makeProcessor()
    const expected = processor.processSync(sample).value
    const session = new StreamSession(processor)
    session.write(sampleBytes.subarray(0, cut.offset))
    session.write(sampleBytes.subarray(cut.offset))
    const actual = session.end().value
    assert.equal(actual, expected)
    assert.equal(actual, sample)
  })
}

check('all three cuts applied as four chunks', () => {
  const processor = makeProcessor()
  const session = new StreamSession(processor)
  let start = 0
  for (const cut of cuts) {
    session.write(sampleBytes.subarray(start, cut.offset))
    start = cut.offset
  }

  session.write(sampleBytes.subarray(start))
  assert.equal(session.end().value, processor.processSync(sample).value)
})

check('every byte boundary of the fixed sample is equivalent', () => {
  const processor = makeProcessor()
  const expected = processor.processSync(sample).value
  for (let offset = 1; offset < sampleBytes.length; offset++) {
    const session = new StreamSession(processor)
    session.write(sampleBytes.subarray(0, offset))
    session.write(sampleBytes.subarray(offset))
    assert.equal(session.end().value, expected, `boundary ${offset}`)
  }
})

check('first parse error position matches processSync', () => {
  const marker = '@@FIRST_ERR@@'
  const bad = `ok ${marker} later ${marker}`
  /**
   * @param {string} document
   * @returns {import('unist').Node}
   */
  const errorParser = (document) => {
    const index = document.indexOf(marker)
    if (index !== -1) {
      const line = document.slice(0, index).split('\n').length
      const column = index - document.lastIndexOf('\n', index - 1) + 1
      const error =
        /** @type {Error & {position?: import('unist').Position}} */ (
          new Error('Unexpected marker')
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

    return parser(document)
  }

  const processor = unified()
  processor.parser = errorParser
  processor.compiler = compiler

  /**
   * @param {() => unknown} run
   * @returns {Error & {position?: import('unist').Position}}
   */
  function capture(run) {
    try {
      run()
    } catch (error) {
      return /** @type {Error & {position?: import('unist').Position}} */ (
        error
      )
    }

    assert.fail('expected a throw')
  }

  const expected = capture(() => processor.processSync(bad))

  const bytes = Buffer.from(bad, 'utf8')
  const at = bad.indexOf(marker)
  const session = new StreamSession(processor)
  session.write(bytes.subarray(0, at + 3))
  session.write(bytes.subarray(at + 3, at + marker.length + 2))
  session.write(bytes.subarray(at + marker.length + 2))

  const actual = capture(() => session.end())

  assert.equal(actual.message, expected.message)
  assert.deepEqual(actual.position, expected.position)
})

check('after a failure, independent documents still process', () => {
  const marker = '@@FAIL@@'
  const processor = unified()
  processor.parser = (document) => {
    if (document.includes(marker)) throw new Error('failed document')
    return parser(document)
  }

  processor.compiler = compiler

  const failed = new StreamSession(processor)
  failed.write(Buffer.from('bad @@FA', 'utf8'))
  failed.write(Buffer.from('IL@@ doc', 'utf8'))
  assert.throws(() => failed.end(), /failed document/)

  const recovery = new StreamSession(processor)
  recovery.write(sampleBytes.subarray(0, 40))
  recovery.write(sampleBytes.subarray(40))
  assert.equal(recovery.end().value, processor.processSync(sample).value)
})

console.log('Gate 2: bounded buffer quality')

check(
  `fixed ${INPUT_BYTES} bytes in ${CHUNK_BYTES}-byte chunks, pending <= ${MAX_PENDING_BYTES}`,
  () => {
    const pattern = '<a href="#density">dense-text-0123456789</a> '
    let document = ''
    while (Buffer.byteLength(document, 'utf8') < INPUT_BYTES) {
      document += pattern
    }

    const bytes = Buffer.from(document, 'utf8').subarray(0, INPUT_BYTES)
    assert.equal(bytes.length, INPUT_BYTES)

    const processor = makeProcessor()
    const session = new StreamSession(processor, {
      maxPendingBytes: MAX_PENDING_BYTES
    })

    let observedMax = 0
    let chunks = 0
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      session.write(bytes.subarray(offset, offset + CHUNK_BYTES))
      chunks++
      observedMax = Math.max(observedMax, session.pendingBytes)
      assert.ok(
        session.pendingBytes <= MAX_PENDING_BYTES,
        `pending ${session.pendingBytes} > ${MAX_PENDING_BYTES} at chunk ${chunks}`
      )
    }

    assert.equal(chunks, INPUT_BYTES / CHUNK_BYTES)
    assert.ok(session.highWaterMarkBytes <= MAX_PENDING_BYTES)

    const file = session.end()
    assert.equal(file.value, bytes.toString('utf8'))
    assert.equal(
      file.value,
      processor.processSync(bytes.toString('utf8')).value
    )

    console.log(
      `    chunks=${chunks} peakPending=${observedMax}B ` +
        `sessionHighWater=${session.highWaterMarkBytes}B cap=${MAX_PENDING_BYTES}B`
    )
  }
)

check(
  'over-long half-tag is force-committed within the bound without data loss',
  () => {
    const document = '<' + 'x'.repeat(12 * KIB) + '>'
    const bytes = Buffer.from(document, 'utf8')
    const session = new StreamSession(makeProcessor(), {
      maxPendingBytes: MAX_PENDING_BYTES
    })
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      session.write(bytes.subarray(offset, offset + CHUNK_BYTES))
      assert.ok(session.pendingBytes <= MAX_PENDING_BYTES)
    }

    assert.ok(session.overflowCount > 0)
    assert.equal(session.end().value, document)
  }
)

console.log(
  `\n${checks - failures}/${checks} checks passed` +
    (failures === 0
      ? ' — acceptance gates PASS'
      : ` — ${failures} check(s) FAILED`)
)

if (failures > 0) {
  process.exitCode = 1
}

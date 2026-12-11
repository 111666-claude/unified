/**
 * Failure-isolation acceptance samples.
 *
 * These fixed samples exercise the two acceptance gates from the task:
 *
 * 1. Functional compatibility — successful output is unchanged and the
 *    parse / validate / transform / compile error categories stay stable and
 *    distinguishable through the existing `process` and `processSync` entry
 *    points.
 * 2. State lifecycle — a failed attempt fully rolls the caller-owned file
 *    back (no partial `value`, `messages`, or positions); correcting the same
 *    file and reprocessing traverses the whole safety chain again; and the
 *    next document never reuses a failed attempt’s state.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {unified} from 'unified'
import {VFile} from 'vfile'
import {
  createFileTransaction,
  getErrorStage,
  isPromiseLike,
  markStage,
  STAGE_COMPILE,
  STAGE_PARSE,
  STAGE_TRANSFORM,
  STAGE_VALIDATE
} from '../lib/isolation.js'
import {simpleCompiler, simpleParser} from './util/simple.js'
import {
  CORRECTED_DOCUMENT,
  BAD_DOCUMENT,
  SAFE_DOCUMENT,
  SAMPLE_DOCUMENT,
  UNSAFE_DOCUMENT,
  contaminateFile,
  correctionParser,
  countingTransformer,
  createCalls,
  failingCompiler,
  failingParser,
  failingTransformer,
  safetyValidator,
  simpleSampleCompiler,
  simpleSampleParser,
  STAGE_ERROR_MESSAGES
} from './util/isolation-samples.js'

/**
 * Assert that `error` is a tagged, stage-categorized error with the fixed
 * message.
 *
 * @param {unknown} error
 * @param {string} stage
 * @param {string} message
 * @returns {void}
 */
function assertStageError(error, stage, message) {
  assert.ok(error instanceof Error, 'expected an Error')
  const tagged = /** @type {Error & {stage?: string}} */ (error)
  assert.equal(tagged.stage, stage, 'error carries the stable stage marker')
  assert.equal(getErrorStage(error), stage, 'stage classifier reads the marker')
  assert.equal(error.message, message, 'original error message is preserved')
}

/**
 * Read the optional literal `value` of a sample node (the base `Node` type
 * only guarantees `type`).
 *
 * @param {import('unist').Node} tree
 * @returns {unknown}
 */
function nodeValue(tree) {
  return /** @type {{value?: unknown}} */ (tree).value
}

/**
 * @typedef {object} PositionFixture
 * @property {{line: number, column: number}} start
 * @property {{line: number, column: number}} end
 */

/**
 * @typedef {object} MessageFixture
 * @property {string} message
 * @property {PositionFixture} position
 */

/**
 * @typedef {object} TxFileFixture
 * @property {string} value
 * @property {boolean} [addedMarker]
 * @property {Array<MessageFixture>} messages
 * @property {Array<string>} history
 * @property {{nested: {keep: number}, untouched: boolean, added?: string}} data
 */

/**
 * Assert the caller-owned file has no residue from a failed attempt.
 *
 * @param {VFile} file
 * @param {string} originalValue
 * @returns {void}
 */
function assertFileRolledBack(file, originalValue) {
  assert.ok(file instanceof VFile, 'the same VFile instance is used')
  assert.equal(file.value, originalValue, 'partial value is restored')
  assert.deepEqual(
    file.messages,
    [],
    'no diagnostics (and therefore no positions) remain'
  )
  assert.deepEqual(file.data, {}, 'no private partial-state markers remain')
  assert.deepEqual(
    Object.keys(file).sort(),
    ['cwd', 'data', 'history', 'messages', 'value'].sort(),
    'no extra properties were left on the file'
  )
  assert.equal(file.history.length, 0, 'file history is untouched')
}

/**
 * Build a processor whose selected stage fails with a fixed contaminated
 * sample, with a counting safety validator wired into the chain.
 *
 * @param {string} stage
 *   One of `STAGE_PARSE`, `STAGE_TRANSFORM`, or `STAGE_COMPILE`.
 * @param {ReturnType<typeof createCalls>} calls
 * @returns {ReturnType<typeof unified>}
 */
function buildStageProcessor(stage, calls) {
  const processor = unified()
  const validator = safetyValidator(calls)

  processor.validator = validator
  processor.compiler = simpleSampleCompiler(calls)

  if (stage === STAGE_PARSE) {
    processor.parser = failingParser(calls)
  } else {
    processor.parser = simpleSampleParser(calls)

    if (stage === STAGE_TRANSFORM) {
      processor.use(function () {
        return failingTransformer(calls)
      })
    } else {
      processor.use(function () {
        return countingTransformer(calls)
      })
      processor.compiler = failingCompiler(calls)
    }
  }

  return processor
}

test('failure isolation: fixed samples fail at each stage and roll the file back', async function (t) {
  const cases = [
    {
      stage: STAGE_PARSE,
      message: STAGE_ERROR_MESSAGES.parse,
      expectedCalls: {parse: 1, validate: 0, transform: 0, compile: 0}
    },
    {
      stage: STAGE_TRANSFORM,
      message: STAGE_ERROR_MESSAGES.transform,
      expectedCalls: {parse: 1, validate: 1, transform: 1, compile: 0}
    },
    {
      stage: STAGE_COMPILE,
      message: STAGE_ERROR_MESSAGES.compile,
      expectedCalls: {parse: 1, validate: 1, transform: 1, compile: 1}
    }
  ]

  for (const item of cases) {
    // The fixed samples are registered and asserted sequentially so each
    // stage’s rollback is observed before the next fixture is built.
    // eslint-disable-next-line no-await-in-loop
    await t.test(
      item.stage + ' failure via promise `process`',
      async function () {
        const calls = createCalls()
        const processor = buildStageProcessor(item.stage, calls)
        const file = new VFile(SAMPLE_DOCUMENT)

        await assert.rejects(
          () => processor.process(file),
          (error) => {
            assertStageError(error, item.stage, item.message)
            return true
          }
        )

        assertFileRolledBack(file, SAMPLE_DOCUMENT)
        assert.deepEqual(calls, item.expectedCalls)
      }
    )

    // eslint-disable-next-line no-await-in-loop
    await t.test(item.stage + ' failure via `processSync`', function () {
      const calls = createCalls()
      const processor = buildStageProcessor(item.stage, calls)
      const file = new VFile(SAMPLE_DOCUMENT)

      assert.throws(
        () => processor.processSync(file),
        (error) => {
          assertStageError(error, item.stage, item.message)
          return true
        }
      )

      assertFileRolledBack(file, SAMPLE_DOCUMENT)
      assert.deepEqual(calls, item.expectedCalls)
    })
  }

  await t.test(
    'the three stage categories are distinct and stable',
    async function () {
      /** @type {Record<string, Error & {stage: string}>} */
      const errors = {}

      for (const stage of [STAGE_PARSE, STAGE_TRANSFORM, STAGE_COMPILE]) {
        const processor = buildStageProcessor(stage, createCalls())
        const file = new VFile(SAMPLE_DOCUMENT)

        try {
          // Sequential fixed samples keep the category comparison deterministic.
          // eslint-disable-next-line no-await-in-loop
          await processor.process(file)
          assert.fail('expected ' + stage + ' to fail')
        } catch (error) {
          errors[stage] = /** @type {Error & {stage: string}} */ (error)
        }
      }

      assert.equal(errors[STAGE_PARSE].stage, STAGE_PARSE)
      assert.equal(errors[STAGE_TRANSFORM].stage, STAGE_TRANSFORM)
      assert.equal(errors[STAGE_COMPILE].stage, STAGE_COMPILE)
      assert.notEqual(
        errors[STAGE_PARSE].message,
        errors[STAGE_TRANSFORM].message
      )
      assert.notEqual(
        errors[STAGE_TRANSFORM].message,
        errors[STAGE_COMPILE].message
      )
    }
  )
})

test('failure isolation: the safety validation step is part of every chain', async function (t) {
  await t.test(
    'runs after parse with the same tree and file identity',
    async function () {
      const calls = createCalls()
      const validator = safetyValidator(calls)
      const processor = unified()

      processor.parser = simpleSampleParser(calls)
      processor.compiler = simpleSampleCompiler(calls)
      processor.validator = validator

      const file = new VFile(SAMPLE_DOCUMENT)
      const result = await processor.process(file)

      assert.equal(validator.record.count, 1)
      assert.equal(validator.record.observations[0].treeType, 'text')
      assert.equal(validator.record.observations[0].value, SAMPLE_DOCUMENT)
      assert.equal(String(result), SAMPLE_DOCUMENT)
      assert.equal(result, file)
      assert.deepEqual(calls, {parse: 1, validate: 1, transform: 0, compile: 1})
    }
  )

  await t.test(
    'a throwing validator failure is categorized and rolled back',
    async function () {
      const calls = createCalls()
      const validator = safetyValidator(calls)
      const processor = unified()

      processor.parser = simpleSampleParser(calls)
      processor.compiler = simpleSampleCompiler(calls)
      processor.validator = validator
      processor.use(function () {
        return countingTransformer(calls)
      })

      const file = new VFile(UNSAFE_DOCUMENT)

      await assert.rejects(
        () => processor.process(file),
        (error) => {
          assertStageError(error, STAGE_VALIDATE, STAGE_ERROR_MESSAGES.validate)
          return true
        }
      )

      assertFileRolledBack(file, UNSAFE_DOCUMENT)
      assert.equal(validator.record.count, 1)
      assert.deepEqual(calls, {parse: 1, validate: 1, transform: 0, compile: 0})
    }
  )

  await t.test(
    'a validator returning an Error fails synchronously (processSync)',
    function () {
      const processor = unified()
      const returned = new Error('validator returned an error')

      processor.parser = simpleParser
      processor.compiler = simpleCompiler
      processor.validator = function () {
        return returned
      }

      const file = new VFile(SAMPLE_DOCUMENT)

      assert.throws(
        () => processor.processSync(file),
        (error) => {
          assert.equal(
            error,
            returned,
            'the returned error identity is preserved'
          )
          assert.equal(
            /** @type {Error & {stage?: string}} */ (error).stage,
            STAGE_VALIDATE
          )
          return true
        }
      )

      assertFileRolledBack(file, SAMPLE_DOCUMENT)
    }
  )

  await t.test(
    'supports asynchronous validators (resolve and reject)',
    async function () {
      const rejected = unified()
      rejected.parser = simpleParser
      rejected.compiler = simpleCompiler
      rejected.validator = async function () {
        throw new Error('async validator rejected')
      }

      const rejectedFile = new VFile(SAMPLE_DOCUMENT)
      await assert.rejects(
        () => rejected.process(rejectedFile),
        (error) => {
          assertStageError(error, STAGE_VALIDATE, 'async validator rejected')
          return true
        }
      )
      assertFileRolledBack(rejectedFile, SAMPLE_DOCUMENT)

      const resolving = unified()
      resolving.parser = simpleParser
      resolving.compiler = simpleCompiler
      let mode = 'reject'
      resolving.validator = async function () {
        if (mode === 'reject') {
          throw new Error('async validator boom')
        }
      }

      const file = new VFile(SAMPLE_DOCUMENT)
      await assert.rejects(
        () => resolving.process(file),
        /async validator boom/
      )
      assertFileRolledBack(file, SAMPLE_DOCUMENT)

      mode = 'resolve'
      const result = await resolving.process(file)
      assert.equal(String(result), SAMPLE_DOCUMENT)
      assert.deepEqual(file.messages, [])
    }
  )

  await t.test(
    'an async validator resolving to an Error fails the chain',
    async function () {
      const processor = unified()
      processor.parser = simpleParser
      processor.compiler = simpleCompiler
      processor.validator = async function () {
        return new Error('async validator returned error')
      }

      await assert.rejects(
        () => processor.process('doc'),
        (error) => {
          assertStageError(
            error,
            STAGE_VALIDATE,
            'async validator returned error'
          )
          return true
        }
      )
    }
  )
})

test('failure isolation: correcting the same file re-runs the complete safety chain', async function (t) {
  await t.test(
    'validator rejection then in-place correction succeeds and re-validates',
    async function () {
      const calls = createCalls()
      const validator = safetyValidator(calls)
      const processor = unified()

      processor.parser = simpleSampleParser(calls)
      processor.compiler = simpleSampleCompiler(calls)
      processor.validator = validator
      processor.use(function () {
        return countingTransformer(calls)
      })

      // First attempt: the fixed unsafe sample fails inside the safety phase.
      const file = new VFile(UNSAFE_DOCUMENT)
      await assert.rejects(
        () => processor.process(file),
        /fixed safety-validation failure/
      )
      assertFileRolledBack(file, UNSAFE_DOCUMENT)
      assert.equal(validator.record.count, 1)
      assert.deepEqual(calls, {parse: 1, validate: 1, transform: 0, compile: 0})

      // The same file is corrected in place (as an editor/harness would do) and
      // reprocessed with the same processor.
      file.value = SAFE_DOCUMENT
      const result = await processor.process(file)

      assert.equal(String(result), SAFE_DOCUMENT)
      assert.equal(result.value, SAFE_DOCUMENT)
      assert.deepEqual(file.messages, [])
      assert.deepEqual(file.data, {})

      // Every phase ran again on the retry, including the safety validator, and
      // the validator observed the corrected value.
      assert.equal(validator.record.count, 2)
      assert.equal(validator.record.observations[0].value, UNSAFE_DOCUMENT)
      assert.equal(validator.record.observations[1].value, SAFE_DOCUMENT)
      assert.deepEqual(calls, {parse: 2, validate: 2, transform: 1, compile: 1})
    }
  )

  await t.test(
    'parser failure then correction re-runs parse and the whole chain',
    async function () {
      const calls = createCalls()
      const validator = safetyValidator(calls)
      const processor = unified()

      processor.parser = correctionParser(calls)
      processor.compiler = simpleSampleCompiler(calls)
      processor.validator = validator

      const file = new VFile(BAD_DOCUMENT)
      await assert.rejects(
        () => processor.process(file),
        /fixed parse-stage failure/
      )
      assertFileRolledBack(file, BAD_DOCUMENT)
      assert.equal(
        calls.validate,
        0,
        'validation is not reached after a parse failure'
      )

      file.value = CORRECTED_DOCUMENT
      const result = await processor.processSync(file)

      assert.equal(String(result), CORRECTED_DOCUMENT)
      assert.equal(result.value, CORRECTED_DOCUMENT)
      assert.deepEqual(file.messages, [])
      assert.equal(validator.record.count, 1)
      assert.deepEqual(calls, {parse: 2, validate: 1, transform: 0, compile: 1})
    }
  )
})

test('failure isolation: the next document never reuses failure state', async function (t) {
  await t.test(
    'sequential sync documents on one processor stay isolated',
    function () {
      const processor = unified()
      processor.parser = simpleSampleParser()
      processor.compiler = simpleSampleCompiler()

      processor.use(function () {
        return function (tree, file) {
          if (nodeValue(tree) === 'poison-doc') {
            contaminateFile(file, STAGE_TRANSFORM)
            throw new Error(STAGE_ERROR_MESSAGES.transform)
          }
        }
      })

      // Failed document A with a caller-owned file.
      const poison = new VFile('poison-doc')
      assert.throws(
        () => processor.processSync(poison),
        /fixed transform-stage failure/
      )
      assertFileRolledBack(poison, 'poison-doc')

      // The next, clean document (string input → fresh file) succeeds with the
      // exact same output the chain would produce without any prior failure.
      const clean = processor.processSync('clean-doc')
      assert.equal(String(clean), 'clean-doc')
      assert.equal(clean.value, 'clean-doc')
      assert.deepEqual(clean.messages, [])

      // Re-processing the still-poisonous same file fails again with the same
      // category and no accumulated diagnostics.
      assert.throws(
        () => processor.processSync(poison),
        /fixed transform-stage failure/
      )
      assertFileRolledBack(poison, 'poison-doc')
      assert.equal(poison.messages.length, 0)
    }
  )

  await t.test(
    'an async transform failure does not leak into the next promise document',
    async function () {
      const processor = unified()
      processor.parser = simpleSampleParser()
      processor.compiler = simpleSampleCompiler()

      processor.use(function () {
        return async function (tree, file) {
          if (nodeValue(tree) === 'async-poison') {
            contaminateFile(file, STAGE_TRANSFORM)
            throw new Error('async transform boom')
          }
        }
      })

      const poison = new VFile('async-poison')
      await assert.rejects(
        () => processor.process(poison),
        /async transform boom/
      )
      assertFileRolledBack(poison, 'async-poison')

      const clean = await processor.process('async-clean')
      assert.equal(String(clean), 'async-clean')
      assert.deepEqual(clean.messages, [])
    }
  )

  await t.test(
    'callback-mode propagation is preserved while isolation still runs',
    function () {
      // A synchronous parser throw in callback mode still escapes `process()`
      // synchronously (historical behavior), after rollback and tagging.
      const parseProcessor = unified()
      parseProcessor.parser = failingParser()
      parseProcessor.compiler = simpleSampleCompiler()
      const parseFile = new VFile(SAMPLE_DOCUMENT)
      /** @type {Error | undefined} */
      let callbackError
      assert.throws(
        () =>
          parseProcessor.process(parseFile, function (error) {
            callbackError = /** @type {Error} */ (error)
          }),
        /fixed parse-stage failure/
      )
      assert.equal(
        callbackError,
        undefined,
        'the callback is not used for sync throws'
      )
      assertFileRolledBack(parseFile, SAMPLE_DOCUMENT)

      // Transform errors are delivered through the callback with the stage tag
      // and the file is rolled back before the callback runs.
      const transformProcessor = unified()
      transformProcessor.parser = simpleSampleParser()
      transformProcessor.compiler = simpleSampleCompiler()
      transformProcessor.use(function () {
        return failingTransformer()
      })
      const transformFile = new VFile(SAMPLE_DOCUMENT)

      return new Promise(function (resolve) {
        transformProcessor.process(transformFile, function (error, file) {
          assertStageError(
            error,
            STAGE_TRANSFORM,
            STAGE_ERROR_MESSAGES.transform
          )
          assert.equal(file, undefined, 'error callbacks receive no file')
          assertFileRolledBack(transformFile, SAMPLE_DOCUMENT)
          resolve(undefined)
        })
      })
    }
  )
})

test('failure isolation: successful output stays consistent with the plain chain', function () {
  const inputs = ['', 'alpha', 'alpha beta', 'line\nline', 'unicode-✓-🎯']

  for (const input of inputs) {
    const plain = unified()
    plain.parser = simpleParser
    plain.compiler = simpleCompiler
    const expected = plain.processSync(input)

    const guarded = unified()
    guarded.parser = simpleParser
    guarded.compiler = simpleCompiler
    guarded.validator = function (tree, file) {
      assert.equal(tree.type, 'text')
      assert.equal(String(file), input)
    }

    guarded.use(function () {
      return countingTransformer()
    })

    const actual = guarded.processSync(input)
    assert.equal(
      String(actual),
      String(expected),
      'serialized output matches for ' + JSON.stringify(input)
    )
    assert.equal(actual.value, expected.value, 'compiled value matches')
    assert.deepEqual(actual.messages, expected.messages, 'diagnostics match')
  }
})

test('failure isolation: transaction and stage helpers', async function (t) {
  await t.test(
    'rolls back reassigned values, added keys, pushes, and in-place edits',
    function () {
      /** @type {TxFileFixture} */
      const file = {
        value: 'original',
        messages: [
          {
            message: 'old',
            position: {start: {line: 1, column: 1}, end: {line: 1, column: 4}}
          }
        ],
        history: ['/a.md'],
        data: {nested: {keep: 1}, untouched: true}
      }

      const transaction = createFileTransaction(file)

      file.value = 'partial'
      file.addedMarker = true
      file.messages.push({
        message: 'new',
        position: {start: {line: 2, column: 1}, end: {line: 2, column: 4}}
      })
      file.messages[0].position.start.line = 99
      file.history.push('/b.md')
      file.data.nested.keep = 2
      file.data.added = 'x'

      transaction.rollback()

      assert.equal(file.value, 'original')
      assert.equal(
        /** @type {Record<string, unknown>} */ (file).addedMarker,
        undefined
      )
      assert.deepEqual(file.messages, [
        {
          message: 'old',
          position: {start: {line: 1, column: 1}, end: {line: 1, column: 4}}
        }
      ])
      assert.deepEqual(file.history, ['/a.md'])
      assert.deepEqual(file.data, {nested: {keep: 1}, untouched: true})

      // Rollback is idempotent.
      transaction.rollback()
      assert.equal(file.value, 'original')
    }
  )

  await t.test(
    'restores a replaced messages array and an in-place mutated Uint8Array',
    function () {
      const bytes = new Uint8Array([1, 2, 3])
      /** @type {{value: Uint8Array, messages: Array<{message: string}>}} */
      const file = {value: bytes, messages: []}
      const transaction = createFileTransaction(file)

      file.value = new Uint8Array([9, 9])
      file.messages = [{message: 'replaced'}]
      transaction.rollback()
      assert.ok(file.value instanceof Uint8Array)
      assert.deepEqual(
        Array.from(/** @type {Uint8Array} */ (file.value)),
        [1, 2, 3]
      )
      assert.deepEqual(file.messages, [])

      const file2 = {value: new Uint8Array([4, 5, 6])}
      const tx2 = createFileTransaction(file2)
      const mutatedBytes = /** @type {Uint8Array} */ (file2.value)
      mutatedBytes[0] = 99
      tx2.rollback()
      assert.deepEqual(Array.from(mutatedBytes), [4, 5, 6])
    }
  )

  await t.test('copies date values and restores reassignment', function () {
    const original = new Date(0)
    const file = {when: original}
    const transaction = createFileTransaction(file)

    file.when = new Date(1000)
    transaction.rollback()

    assert.notEqual(
      file.when,
      original,
      'restored value is the detached snapshot copy'
    )
    assert.equal(file.when.getTime(), 0)
  })

  await t.test(
    'markStage and getErrorStage round-trip categories',
    function () {
      const error = /** @type {Error & {stage?: string}} */ (new Error('boom'))
      assert.equal(markStage(error, STAGE_PARSE), error)
      assert.equal(error.stage, STAGE_PARSE)
      assert.equal(getErrorStage(error), STAGE_PARSE)
      assert.equal(getErrorStage(new Error('untagged')), undefined)
      assert.equal(getErrorStage('plain string'), undefined)

      const stringError = 'not an object'
      assert.equal(markStage(stringError, STAGE_COMPILE), stringError)
    }
  )

  await t.test('isPromiseLike recognizes thenables', function () {
    assert.equal(isPromiseLike(Promise.resolve(1)), true)
    // Intentionally construct a thenable to exercise the duck-typing guard.
    // eslint-disable-next-line unicorn/no-thenable
    assert.equal(isPromiseLike({then() {}}), true)
    assert.equal(
      isPromiseLike(function () {}),
      false
    )
    assert.equal(isPromiseLike({}), false)
    assert.equal(isPromiseLike(null), false)
    assert.equal(isPromiseLike('then'), false)
  })
})

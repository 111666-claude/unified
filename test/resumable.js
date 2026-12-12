/**
 * @import {Node} from 'unist'
 * @import {VFile} from 'vfile'
 */

import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdtemp, readdir, rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {promisify} from 'node:util'
import test from 'node:test'
import {unified} from 'unified'
import {
  BadBlockError,
  CanceledError,
  Checkpoint,
  createFileStore,
  createMemoryStore
} from '../lib/checkpoint.js'
import {processResumable} from '../lib/resumable.js'
import {
  blockCompiler,
  blockParser,
  cancelAtTransformer,
  upperCaseTransformer
} from './util/block.js'

/**
 * @typedef {import('./util/block.js').BlockContext} BlockContext
 * @typedef {import('./util/block.js').WordBlock} WordBlock
 */

/**
 * The JSON object printed by `test/util/resume-helper.js`.
 *
 * @typedef HelperResult
 * @property {string} status
 * @property {string | undefined} [errorName]
 * @property {number | undefined} [blockIndex]
 * @property {string | undefined} [value]
 */

const execFileAsync = promisify(execFile)
const DOCUMENT = 'alpha bravo charlie delta echo'
const REFERENCE = 'ALPHA|BRAVO|CHARLIE|DELTA|ECHO'

/**
 * Parse the JSON printed by the resume helper.
 *
 * @param {string} stdout
 * @returns {HelperResult}
 */
function parseHelper(stdout) {
  return /** @type {HelperResult} */ (JSON.parse(stdout))
}

/**
 * A block transformer as used in these tests.
 *
 * @typedef {(
 *   block: WordBlock,
 *   file: VFile,
 *   context: BlockContext,
 *   next?: (error?: Error | null) => void
 * ) => unknown} BlockTransformerFn
 */

/**
 * Build a processor with the shared parser/compiler and the given block
 * transformers.
 *
 * @param {Array<BlockTransformerFn>} transformers
 * @returns {import('unified').Processor}
 */
function processorWith(transformers) {
  const processor = unified()
  processor.parser = blockParser
  processor.compiler = blockCompiler

  for (const transformer of transformers) {
    processor.use(
      /** @type {import('unified').Plugin} */ (
        function () {
          return /** @type {any} */ (transformer)
        }
      )
    )
  }

  return processor
}

/**
 * A plain processor that upper-cases every block, used as the "one-shot"
 * reference under identical block semantics.
 *
 * @returns {import('unified').Processor}
 */
function referenceProcessor() {
  return processorWith([
    /** @type {BlockTransformerFn} */ (
      function (block, file, context) {
        return upperCaseTransformer([])(block, file, context)
      }
    )
  ])
}

test('processResumable', async function (t) {
  await t.test(
    'should match a one-shot run without cancellation',
    async function () {
      const store = createMemoryStore()
      const visited = /** @type {Array<number>} */ ([])
      const processor = processorWith([upperCaseTransformer(visited)])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })

      assert.equal(String(file), REFERENCE)
      assert.deepEqual(visited, [0, 1, 2, 3, 4])
      // Success cleans up its checkpoint.
      assert.equal(await Checkpoint.load(store, 'doc'), undefined)
    }
  )

  await t.test(
    'should keep the regular `process` entry working',
    async function () {
      // The new feature is opt-in and must not change the classic entry point.
      const processor = unified()
      processor.parser = blockParser
      processor.compiler = blockCompiler
      const file = await processor.process(DOCUMENT)
      assert.equal(String(file), 'alpha|bravo|charlie|delta|echo')
    }
  )

  await t.test(
    'should cancel after a completed block and persist a boundary',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        upperCaseTransformer([]),
        // Two transformers: cancellation requested from the second one.
        cancelAtTransformer(1)
      ])

      await assert.rejects(
        function () {
          return processResumable(processor, DOCUMENT, {
            store,
            documentId: 'doc'
          })
        },
        function (error) {
          return (
            error instanceof CanceledError &&
            /block 1/.test(error.message) &&
            error.checkpoint.data.blockIndex === 2 &&
            error.checkpoint.data.state === 'running'
          )
        }
      )

      const checkpoint = await Checkpoint.load(store, 'doc')
      assert.ok(checkpoint)
      assert.equal(checkpoint.data.blockIndex, 2)
      const tree = /** @type {import('./util/block.js').BlockRoot} */ (
        /** @type {unknown} */ (checkpoint.data.tree)
      )
      // The two completed blocks carry their transformed values; later blocks
      // are untouched parsed input.
      assert.equal(tree.children[0].value, 'ALPHA')
      assert.equal(tree.children[1].value, 'BRAVO')
      assert.equal(tree.children[2].value, 'charlie')
    }
  )

  await t.test(
    'should resume from the boundary and equal the one-shot result',
    async function () {
      const store = createMemoryStore()
      const canceling = processorWith([
        upperCaseTransformer([]),
        cancelAtTransformer(1)
      ])

      await assert.rejects(function () {
        return processResumable(canceling, DOCUMENT, {
          store,
          documentId: 'doc'
        })
      }, CanceledError)

      const visited = /** @type {Array<number>} */ ([])
      const resuming = processorWith([upperCaseTransformer(visited)])
      const file = await processResumable(resuming, DOCUMENT, {
        store,
        documentId: 'doc'
      })

      assert.equal(String(file), REFERENCE)
      // Only the uncompleted blocks are revisited — no duplicated node work.
      assert.deepEqual(visited, [2, 3, 4])
      assert.equal(await Checkpoint.load(store, 'doc'), undefined)
    }
  )

  await t.test(
    'should survive a real process boundary via the file store',
    async function () {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'unified-resumable-')
      )

      try {
        const helper = path.join(
          path.dirname(new URL(import.meta.url).pathname),
          'util',
          'resume-helper.js'
        )

        // First process: parse, transform two blocks, cancel and exit.
        const first = await execFileAsync(process.execPath, [
          '--conditions',
          'development',
          helper,
          directory,
          DOCUMENT,
          'cancel',
          '1'
        ])
        const firstResult = parseHelper(first.stdout)
        assert.equal(firstResult.status, 'canceled')
        assert.equal(firstResult.errorName, 'CanceledError')
        assert.equal(firstResult.blockIndex, 2)

        // A checkpoint file exists on disk for a new process to pick up.
        const files = await readdir(directory)
        assert.ok(files.includes('doc.checkpoint.json'))

        // Second process: a brand-new Node process resumes and finishes.
        const second = await execFileAsync(process.execPath, [
          '--conditions',
          'development',
          helper,
          directory,
          DOCUMENT,
          'resume'
        ])
        const secondResult = parseHelper(second.stdout)
        assert.equal(secondResult.status, 'done')
        assert.equal(secondResult.value, REFERENCE)

        // The completed run removed its checkpoint.
        const remaining = await readdir(directory)
        assert.deepEqual(remaining, [])
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )

  await t.test(
    'should keep repeated cancellation at the same boundary idempotent',
    async function () {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'unified-resumable-')
      )

      try {
        const helper = path.join(
          path.dirname(new URL(import.meta.url).pathname),
          'util',
          'resume-helper.js'
        )
        const arguments_ = function (
          /** @type {string} */ mode,
          /** @type {number} */ block
        ) {
          return [
            '--conditions',
            'development',
            helper,
            directory,
            DOCUMENT,
            mode,
            String(block)
          ]
        }

        // Cancel after block 1, then again (from a new process) after block 3,
        // then finish. Every cancellation reuses the same checkpoint record.
        const first = await execFileAsync(
          process.execPath,
          arguments_('cancel', 1)
        )
        const r1 = parseHelper(first.stdout)
        assert.equal(r1.blockIndex, 2)

        const second = await execFileAsync(
          process.execPath,
          arguments_('cancel', 3)
        )
        const r2 = parseHelper(second.stdout)
        // Resumed from block 2; canceled after completing block 3.
        assert.equal(r2.blockIndex, 4)

        // Re-loading the same checkpoint again yields the identical boundary
        // (idempotent persistence, no duplicate or skipped block).
        const checkpoint = await Checkpoint.load(
          createFileStore(directory),
          'doc'
        )
        assert.ok(checkpoint)
        assert.equal(checkpoint.data.blockIndex, 4)

        const third = await execFileAsync(
          process.execPath,
          arguments_('resume', 0)
        )
        const r3 = parseHelper(third.stdout)
        assert.equal(r3.status, 'done')
        assert.equal(r3.value, REFERENCE)
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )

  await t.test(
    'should terminate only the bad document and keep later documents working',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        upperCaseTransformer([]),
        function (block, _file, context) {
          if (context.blockIndex === 1) {
            throw new BadBlockError('block is truncated')
          }
        }
      ])

      // The bad document fails and stays failed.
      await assert.rejects(
        function () {
          return processResumable(processor, DOCUMENT, {
            store,
            documentId: 'bad-doc'
          })
        },
        function (error) {
          return (
            error instanceof BadBlockError && /truncated/.test(error.message)
          )
        }
      )

      const failed = await Checkpoint.load(store, 'bad-doc')
      assert.ok(failed)
      assert.equal(failed.data.state, 'failed')
      assert.equal(failed.data.failureReason, 'block is truncated')

      // Resuming a failed document keeps failing instead of corrupting state.
      await assert.rejects(function () {
        return processResumable(referenceProcessor(), DOCUMENT, {
          store,
          documentId: 'bad-doc'
        })
      }, BadBlockError)

      // A different document is completely unaffected.
      const good = await processResumable(referenceProcessor(), DOCUMENT, {
        store,
        documentId: 'good-doc'
      })
      assert.equal(String(good), REFERENCE)
      assert.equal(await Checkpoint.load(store, 'good-doc'), undefined)
      // The failed record is left in place for inspection.
      assert.ok(await Checkpoint.load(store, 'bad-doc'))
    }
  )

  await t.test(
    'should never commit a block when its transformer throws mid-way',
    async function () {
      const store = createMemoryStore()
      // First transformer mutates; the second throws on block 2.
      const throwing = processorWith([
        upperCaseTransformer([]),
        /** @type {BlockTransformerFn} */ (
          function (_block, _file, context) {
            if (context.blockIndex === 2) {
              throw new BadBlockError('incomplete')
            }
          }
        )
      ])

      await assert.rejects(function () {
        return processResumable(throwing, DOCUMENT, {
          store,
          documentId: 'doc'
        })
      }, BadBlockError)

      const checkpoint = await Checkpoint.load(store, 'doc')
      assert.ok(checkpoint)
      // Boundary stays at 2: blocks 0 and 1 committed, block 2 was never
      // committed and therefore never replayed on resume.
      assert.equal(checkpoint.data.blockIndex, 2)
      assert.equal(checkpoint.data.state, 'failed')

      // The good document path still works with a fresh id.
      const good = await processResumable(referenceProcessor(), DOCUMENT, {
        store,
        documentId: 'other'
      })
      assert.equal(String(good), REFERENCE)
    }
  )

  await t.test(
    'should visit every block exactly once across the whole pipeline',
    async function () {
      const store = createMemoryStore()
      const visitedA = /** @type {Array<number>} */ ([])
      const visitedB = /** @type {Array<number>} */ ([])

      const canceling = processorWith([
        upperCaseTransformer(visitedA),
        /** @type {BlockTransformerFn} */ (
          function (block, file, context) {
            visitedB.push(context.blockIndex)
            if (context.blockIndex === 2) {
              context.cancel()
            }
          }
        )
      ])

      await assert.rejects(function () {
        return processResumable(canceling, DOCUMENT, {
          store,
          documentId: 'doc'
        })
      }, CanceledError)

      const resumedVisitedA = /** @type {Array<number>} */ ([])
      const resumedVisitedB = /** @type {Array<number>} */ ([])
      const resuming = processorWith([
        upperCaseTransformer(resumedVisitedA),
        /** @type {BlockTransformerFn} */ (
          function (block, file, context) {
            resumedVisitedB.push(context.blockIndex)
          }
        )
      ])

      await processResumable(resuming, DOCUMENT, {
        store,
        documentId: 'doc'
      })

      // Combined, each transformer saw each index exactly once.
      assert.deepEqual([...visitedA, ...resumedVisitedA], [0, 1, 2, 3, 4])
      assert.deepEqual([...visitedB, ...resumedVisitedB], [0, 1, 2, 3, 4])
    }
  )

  await t.test(
    'should support callback-style (`next`) transformers',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (block, _file, context, next) {
            if ('value' in block && typeof block.value === 'string') {
              block.value = block.value.toUpperCase()
            }

            setImmediate(function () {
              if (next) {
                next()
              }
            })
          }
        )
      ])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
    }
  )

  await t.test(
    'should reject a tree without block children',
    async function () {
      const store = createMemoryStore()
      const processor = unified()
      processor.parser = function () {
        return {type: 'node'}
      }

      processor.compiler = blockCompiler

      await assert.rejects(function () {
        return processResumable(processor, DOCUMENT, {
          store,
          documentId: 'doc'
        })
      }, /without `children` blocks/)
    }
  )

  await t.test(
    'should derive the document id from a vfile path when not given',
    async function () {
      const directory = await mkdtemp(
        path.join(os.tmpdir(), 'unified-resumable-')
      )

      try {
        const {VFile} = await import('vfile')
        const store = createFileStore(directory)
        const processor = processorWith([
          upperCaseTransformer([]),
          cancelAtTransformer(0)
        ])
        const file = new VFile({path: 'named.txt', value: DOCUMENT})

        await assert.rejects(function () {
          return processResumable(processor, file, {store})
        }, CanceledError)

        const files = await readdir(directory)
        assert.ok(files.includes('named.txt.checkpoint.json'))
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )

  await t.test(
    'should start fresh when `resume: false` despite an existing checkpoint',
    async function () {
      const store = createMemoryStore()
      const canceling = processorWith([
        upperCaseTransformer([]),
        cancelAtTransformer(1)
      ])

      await assert.rejects(function () {
        return processResumable(canceling, DOCUMENT, {
          store,
          documentId: 'doc'
        })
      }, CanceledError)

      // A non-resuming run ignores the old boundary and processes everything.
      const visited = /** @type {Array<number>} */ ([])
      const fresh = processorWith([upperCaseTransformer(visited)])
      const file = await processResumable(fresh, DOCUMENT, {
        store,
        documentId: 'doc',
        resume: false
      })

      assert.equal(String(file), REFERENCE)
      assert.deepEqual(visited, [0, 1, 2, 3, 4])
    }
  )

  await t.test(
    'should isolate checkpoints so documents never cross-pollute',
    async function () {
      const store = createMemoryStore()

      const canceling = processorWith([
        upperCaseTransformer([]),
        cancelAtTransformer(0)
      ])

      // Two documents canceled at different points.
      await assert.rejects(function () {
        return processResumable(canceling, 'one two three', {
          store,
          documentId: 'a'
        })
      }, CanceledError)

      await assert.rejects(function () {
        return processResumable(
          processorWith([upperCaseTransformer([]), cancelAtTransformer(1)]),
          'four five six',
          {store, documentId: 'b'}
        )
      }, CanceledError)

      const checkpointA = await Checkpoint.load(store, 'a')
      const checkpointB = await Checkpoint.load(store, 'b')
      assert.ok(checkpointA)
      assert.ok(checkpointB)
      assert.equal(checkpointA.data.document, 'one two three')
      assert.equal(checkpointB.data.document, 'four five six')
      assert.equal(checkpointA.data.blockIndex, 1)
      assert.equal(checkpointB.data.blockIndex, 2)

      // Finish both; each resumes only its own prefix.
      const a = await processResumable(referenceProcessor(), 'one two three', {
        store,
        documentId: 'a'
      })
      const b = await processResumable(referenceProcessor(), 'four five six', {
        store,
        documentId: 'b'
      })

      assert.equal(String(a), 'ONE|TWO|THREE')
      assert.equal(String(b), 'FOUR|FIVE|SIX')
    }
  )

  await t.test(
    'should use a returned replacement block from a transformer',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (block) {
            // Return a brand-new node instead of mutating, exercising the
            // non-nullish output branch.
            return {
              ...block,
              value: 'value' in block ? String(block.value).toUpperCase() : ''
            }
          }
        )
      ])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
    }
  )

  await t.test(
    'should keep the block when a transformer returns `null`',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        upperCaseTransformer([]),
        /** @type {BlockTransformerFn} */ (
          function () {
            return null
          }
        )
      ])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
    }
  )

  await t.test(
    'should propagate a non-bad-block transformer error unchanged',
    async function () {
      const store = createMemoryStore()
      const boom = new Error('unexpected')
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function () {
            throw boom
          }
        )
      ])

      await assert.rejects(
        function () {
          return processResumable(processor, DOCUMENT, {
            store,
            documentId: 'doc'
          })
        },
        function (error) {
          return error === boom
        }
      )
    }
  )

  await t.test(
    'should store a non-value compile result on `file.result`',
    async function () {
      const store = createMemoryStore()
      const processor = unified()
      processor.parser = blockParser
      // Return a plain object, which is not a string/Uint8Array value.
      // @ts-expect-error: custom non-text compile result stored on `file.result`
      processor.compiler = function (tree) {
        return {tree}
      }

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.ok(file.result)
      // A non-value result leaves the original document value untouched.
      assert.equal(file.value, DOCUMENT)
    }
  )

  await t.test(
    'should accept a `Uint8Array` compiler value',
    async function () {
      const store = createMemoryStore()
      const processor = unified()
      processor.parser = blockParser
      processor.compiler = function (tree) {
        return new TextEncoder().encode(blockCompiler(tree))
      }

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      // No transformers, so the compiled value keeps the lower-case input.
      assert.deepEqual(
        file.value,
        new TextEncoder().encode('alpha|bravo|charlie|delta|echo')
      )
    }
  )

  await t.test(
    'should recover a `stringified` checkpoint without retransforming',
    async function () {
      const store = createMemoryStore()

      // Arrange a fully transformed tree left in the `stringified` state, as
      // a crash after compilation would leave behind.
      const processor = referenceProcessor()
      processor.freeze()
      const tree = processor.parse(DOCUMENT)
      const checkpoint = Checkpoint.create('doc', DOCUMENT, tree)
      const root = /** @type {import('./util/block.js').BlockRoot} */ (
        /** @type {unknown} */ (checkpoint.data.tree)
      )
      for (const child of root.children) {
        child.value = child.value.toUpperCase()
      }

      checkpoint.data.state = 'stringified'
      checkpoint.data.blockIndex = root.children.length
      await checkpoint.save(store)

      const file = await processResumable(referenceProcessor(), DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
      assert.equal(await Checkpoint.load(store, 'doc'), undefined)
    }
  )

  await t.test(
    'should reprocess from scratch for a leftover `complete` checkpoint',
    async function () {
      const store = createMemoryStore()
      const processor = referenceProcessor()
      processor.freeze()
      const checkpoint = Checkpoint.create(
        'doc',
        DOCUMENT,
        processor.parse(DOCUMENT)
      )
      checkpoint.data.state = 'complete'
      checkpoint.data.blockIndex = 5
      await checkpoint.save(store)

      const file = await processResumable(referenceProcessor(), DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
      assert.equal(await Checkpoint.load(store, 'doc'), undefined)
    }
  )

  await t.test(
    'should resume a failed document without a stored reason',
    async function () {
      const store = createMemoryStore()
      const processor = referenceProcessor()
      processor.freeze()
      const checkpoint = Checkpoint.create(
        'doc',
        DOCUMENT,
        processor.parse(DOCUMENT)
      )
      checkpoint.data.state = 'failed'
      await checkpoint.save(store)

      await assert.rejects(function () {
        return processResumable(referenceProcessor(), DOCUMENT, {
          store,
          documentId: 'doc'
        })
      }, /unknown reason/)
    }
  )

  await t.test(
    'should default the document id when no path is available',
    async function () {
      const store = createMemoryStore()
      const file = await processResumable(referenceProcessor(), DOCUMENT, {
        store
      })
      assert.equal(String(file), REFERENCE)
      // The default id was used and cleaned up on success.
      assert.equal(await Checkpoint.load(store, 'document'), undefined)
    }
  )

  await t.test(
    'should reject a callback-style transformer that passes an error',
    async function () {
      const store = createMemoryStore()
      const boom = new Error('next-error')
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (_block, _file, _context, next) {
            setImmediate(function () {
              if (next) {
                next(boom)
              }
            })
          }
        )
      ])

      await assert.rejects(
        function () {
          return processResumable(processor, DOCUMENT, {
            store,
            documentId: 'doc'
          })
        },
        function (error) {
          return error === boom
        }
      )
    }
  )

  await t.test(
    'should support a callback-style transformer returning a promise',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (block, _file, _context, _next) {
            if ('value' in block && typeof block.value === 'string') {
              block.value = block.value.toUpperCase()
            }

            // Resolves without calling `next`: the promise branch settles it.
            return Promise.resolve()
          }
        )
      ])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
    }
  )

  await t.test(
    'should ignore a rejected promise from a settled callback transformer',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (block, _file, _context, next) {
            if ('value' in block && typeof block.value === 'string') {
              block.value = block.value.toUpperCase()
            }

            // Settles through `next` first; the later rejection is ignored.
            if (next) {
              next()
            }

            return Promise.reject(new Error('late'))
          }
        )
      ])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
    }
  )

  await t.test(
    'should ignore a second `next` call from a transformer',
    async function () {
      const store = createMemoryStore()
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (block, _file, _context, next) {
            if ('value' in block && typeof block.value === 'string') {
              block.value = block.value.toUpperCase()
            }

            if (next) {
              next()
              // A duplicate call must be a no-op (the settled guard).
              next(new Error('duplicate'))
            }
          }
        )
      ])

      const file = await processResumable(processor, DOCUMENT, {
        store,
        documentId: 'doc'
      })
      assert.equal(String(file), REFERENCE)
    }
  )

  await t.test(
    'should reject when a callback-style transformer returns a rejected promise',
    async function () {
      const store = createMemoryStore()
      const boom = new Error('promise-reject')
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (_block, _file, _context, _next) {
            // Four params marks it callback-style, but it settles only via a
            // rejected promise, never calling `next`.
            return Promise.reject(boom)
          }
        )
      ])

      await assert.rejects(
        function () {
          return processResumable(processor, DOCUMENT, {
            store,
            documentId: 'doc'
          })
        },
        function (error) {
          return error === boom
        }
      )
    }
  )

  await t.test(
    'should propagate a synchronous throw from a callback-style transformer',
    async function () {
      const store = createMemoryStore()
      const boom = new Error('sync-throw')
      const processor = processorWith([
        /** @type {BlockTransformerFn} */ (
          function (_block, _file, _context, _next) {
            throw boom
          }
        )
      ])

      await assert.rejects(
        function () {
          return processResumable(processor, DOCUMENT, {
            store,
            documentId: 'doc'
          })
        },
        function (error) {
          return error === boom
        }
      )
    }
  )
})

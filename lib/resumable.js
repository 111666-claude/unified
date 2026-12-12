/**
 * @import {Node, Parent} from 'unist'
 * @import {Compatible, VFile as VFileType} from 'vfile'
 * @import {Processor} from './index.js'
 * @import {
 *   Checkpoint as CheckpointType,
 *   CheckpointState,
 *   CheckpointStore
 * } from './checkpoint.js'
 */

/**
 * Resumable, checkpointed streaming processing.
 *
 * This module sits next to the regular {@linkcode Processor} entry points
 * (`parse`, `run`, `stringify`, `process`).
 * Those keep working exactly as before; resumable processing is opt-in.
 *
 * A document is processed block by block.
 * A **block** is a child node of the parsed root tree: the parser yields a
 * root whose `children` are the blocks, and every block is transformed
 * atomically by every configured transformer before its boundary is
 * committed.
 *
 * Cancellation is cooperative: a transformer asks for it through the
 * {@linkcode BlockContext} it receives as its third argument.
 * The current block is finished first (an incomplete block is never
 * persisted), then a {@linkcode Checkpoint} is saved and the run rejects
 * with a stable {@linkcode CanceledError}.
 * A later process loads the checkpoint and continues from the first
 * uncompleted block, so the final result is identical to a one-shot run.
 */

import {VFile} from 'vfile'
import {BadBlockError, CanceledError, Checkpoint} from './checkpoint.js'
/**
 * @template {Node} [Block=Node]
 *   The node a block transformer receives (default: `Node`).
 * @callback BlockTransformer
 *   Transform a single block.
 *
 *   The transformer receives the block, its file, and a
 *   {@linkcode BlockContext}.
 *   It returns the changed block (or `undefined` to keep it), or a promise
 *   of one, and may request cancellation through the context.
 *
 *   If it cannot finish the block atomically — the block is truncated or
 *   otherwise malformed — it should throw a {@linkcode BadBlockError}, which
 *   terminates the current document without touching later documents.
 * @param {Block} block
 *   Block to transform.
 * @param {VFileType} file
 *   File associated with the document.
 * @param {BlockContext} context
 *   Block context, used to request cancellation.
 * @returns {Promise<Block | undefined | void> | Block | undefined | void}
 *   Changed block, or `undefined` to keep the current one.
 */

/**
 * @typedef BlockContext
 *   Context passed to each invocation of a block transformer.
 * @property {number} blockIndex
 *   Zero-based index of the block within the root tree.
 * @property {number} blockCount
 *   Total number of blocks in the document.
 * @property {string} documentId
 *   Identifier of the document being processed.
 * @property {() => void} cancel
 *   Request cancellation after the current block completes.
 *
 *   Calling it more than once, or after the block is done, is harmless.
 */

/**
 * A `next` callback passed to callback-style block transformers.
 *
 * @typedef {(error?: Error | null, output?: Node) => void} BlockNext
 */

/**
 * A block transformer, in either promise/return style or `next`-callback
 * style.
 *
 * The `next` parameter is only present for callback-style transformers
 * (those declaring four parameters); it is otherwise `undefined`.
 *
 * @typedef {(
 *   block: Node,
 *   file: VFileType,
 *   context: BlockContext,
 *   next: BlockNext | undefined
 * ) => unknown} BlockTransformFn
 */

/**
 * The small slice of a `trough` pipeline this module relies on.
 *
 * @typedef Pipeline
 * @property {(middleware: BlockTransformFn) => Pipeline} use
 */

/**
 * @typedef ResumableOptions
 *   Options for {@linkcode processResumable}.
 * @property {string | undefined} [documentId]
 *   Stable identifier of the document.
 *   Defaults to the path of the given `VFile`, or `'document'`.
 *   It is also the key under which the checkpoint is stored.
 * @property {CheckpointStore} store
 *   Backend used to persist checkpoints.
 * @property {boolean | undefined} [resume]
 *   Whether to resume from an existing checkpoint (default: `true`).
 *   When `false`, any existing checkpoint for the same id is replaced.
 */

/**
 * Process one document with persistent cancellation checkpoints.
 *
 * Semantics:
 *
 * *   When no checkpoint exists, the document is parsed and a `'parsed'`
 *     checkpoint is written before any block is transformed.
 * *   Each block passes through every configured transformer as one atomic
 *     unit.
 *     Only after it completes is the block boundary advanced and a
 *     `'running'` checkpoint persisted.
 * *   When a transformer requests cancellation, the current block is
 *     finished, the checkpoint is saved, and the returned promise rejects
 *     with a {@linkcode CanceledError}.
 *     Resuming (the same call in a new process) continues at the first
 *     uncompleted block.
 * *   A {@linkcode BadBlockError} marks the checkpoint `'failed'`; the
 *     document is terminated and the promise rejects.
 *     Other documents are unaffected and can still be processed with their
 *     own ids.
 * *   On success the result is identical to a one-shot
 *     {@linkcode Processor.prototype.process} run, and the checkpoint is
 *     removed.
 *
 * @param {Processor} processor
 *   Frozen (or freezable) processor with a parser and a compiler.
 *   Its transformers are treated as block transformers.
 * @param {Compatible | undefined} file
 *   File to process; typically a `string` or a `VFile`.
 * @param {ResumableOptions} options
 *   Resumable options (at minimum a checkpoint `store`).
 * @returns {Promise<VFileType>}
 *   Processed file, matching the one-shot `process` result.
 * @throws {CanceledError}
 *   When a transformer requested cancellation; the checkpoint is persisted.
 * @throws {BadBlockError}
 *   When a block could not be completed; the document is marked failed.
 */
export async function processResumable(processor, file, options) {
  const store = options.store
  const documentId = options.documentId || idFor(file)
  const shouldResume = options.resume !== false

  processor.freeze()

  const existing = shouldResume
    ? await Checkpoint.load(store, documentId)
    : undefined

  /** @type {CheckpointType} */
  let checkpoint

  /** @type {VFileType} */
  let realFile

  if (existing) {
    if (existing.failed) {
      // A bad block already terminated this document; don’t touch other
      // documents, and don’t silently reprocess this one.
      throw new BadBlockError(
        'Document `' +
          documentId +
          '` terminated because of a bad block: ' +
          (existing.data.failureReason || 'unknown reason')
      )
    }

    if (existing.complete) {
      // A completed checkpoint should normally have been removed; handle it
      // gracefully by cleaning up and reprocessing from scratch.
      await existing.remove(store)
      checkpoint = await parseAndCheckpoint(processor, file, documentId, store)
    } else {
      checkpoint = existing
    }

    realFile = vfileFrom(file, checkpoint.data.document)
  } else {
    checkpoint = await parseAndCheckpoint(processor, file, documentId, store)
    realFile = vfileFrom(file, checkpoint.data.document)
  }

  const root = /** @type {Parent} */ (
    /** @type {unknown} */ (checkpoint.data.tree)
  )

  if (!Array.isArray(root.children)) {
    throw new BadBlockError(
      'Cannot process resumably: parser yielded a tree without `children` blocks'
    )
  }

  const transformers = blockTransformersOf(processor)

  // Transform blocks from the committed boundary onward.
  // The boundary (`blockIndex`) only moves after a block fully completes, so
  // a resumed run never replays a committed block nor skips an incomplete one.
  let blockIndex = checkpoint.data.blockIndex

  while (blockIndex < root.children.length) {
    const startIndex = blockIndex
    let cancellationRequested = false

    /** @type {BlockContext} */
    const context = {
      blockIndex,
      blockCount: root.children.length,
      documentId,
      cancel() {
        cancellationRequested = true
      }
    }

    let block = root.children[blockIndex]

    try {
      for (const transformer of transformers) {
        // Transformers run in order; each block is an atomic unit.
        // eslint-disable-next-line no-await-in-loop
        const output = await invokeTransformer(
          transformer,
          block,
          realFile,
          context
        )

        if (output !== undefined && output !== null) {
          block = output
        }
      }
    } catch (error) {
      if (error instanceof BadBlockError) {
        // eslint-disable-next-line no-await-in-loop
        await markFailed(checkpoint, store, error)
        throw error
      }

      throw error
    }

    // Commit the block boundary atomically, then persist before any further
    // block can observe an in-between state.
    root.children[blockIndex] = block
    blockIndex++
    checkpoint.data.blockIndex = blockIndex
    checkpoint.data.state = stateAfterBlock(blockIndex, root.children.length)
    // eslint-disable-next-line no-await-in-loop
    await checkpoint.save(store)

    if (cancellationRequested) {
      // The checkpoint saved above already represents the canceled state;
      // saving it again is a harmless rewrite, so a repeated cancellation at
      // the same boundary stays idempotent.
      // eslint-disable-next-line no-await-in-loop
      await checkpoint.save(store)
      throw new CanceledError(
        'Processing of document `' +
          documentId +
          '` was canceled at block boundary after block ' +
          startIndex,
        checkpoint
      )
    }
  }

  // Every block was transformed; compile exactly like the one-shot entry.
  const compileResult = processor.stringify(
    /** @type {Node} */ (/** @type {unknown} */ (root)),
    realFile
  )

  if (looksLikeAValue(compileResult)) {
    realFile.value = compileResult
  } else {
    realFile.result = compileResult
  }

  checkpoint.data.state = 'stringified'
  await checkpoint.save(store)

  // The final, observable hand-off: mark complete and clean up. A crash in
  // another process can only leave `'stringified'`, which resumes straight
  // here instead of retransforming blocks.
  checkpoint.data.state = 'complete'
  await checkpoint.save(store)
  await checkpoint.remove(store)

  return realFile
}

/**
 * Parse a document and persist the initial `'parsed'` checkpoint.
 *
 * @param {Processor} processor
 * @param {Compatible | undefined} file
 * @param {string} documentId
 * @param {CheckpointStore} store
 * @returns {Promise<CheckpointType>}
 */
async function parseAndCheckpoint(processor, file, documentId, store) {
  const realFile = vfileFrom(file)
  const tree = processor.parse(realFile)
  const checkpoint = Checkpoint.create(
    documentId,
    String(realFile),
    /** @type {Node} */ (/** @type {unknown} */ (tree))
  )
  await checkpoint.save(store)
  return checkpoint
}

/**
 * Mark a checkpoint failed and persist it.
 *
 * @param {CheckpointType} checkpoint
 * @param {CheckpointStore} store
 * @param {BadBlockError} error
 * @returns {Promise<void>}
 */
async function markFailed(checkpoint, store, error) {
  checkpoint.data.state = 'failed'
  checkpoint.data.failureReason = error.message
  await checkpoint.save(store)
}

/**
 * Determine the state right after committing a block.
 *
 * @param {number} blockIndex
 * @param {number} blockCount
 * @returns {CheckpointState}
 */
function stateAfterBlock(blockIndex, blockCount) {
  return blockIndex >= blockCount ? 'stringified' : 'running'
}

/**
 * Invoke one block transformer, supporting both promise and
 * `next`-callback styles, matching trough’s calling convention.
 *
 * @param {BlockTransformFn} transformer
 * @param {Node} block
 * @param {VFileType} file
 * @param {BlockContext} context
 * @returns {Promise<Node | undefined>}
 */
function invokeTransformer(transformer, block, file, context) {
  // A transformer that declares a fourth parameter expects `next`.
  const expectsCallback = transformer.length > 3

  if (!expectsCallback) {
    return /** @type {Promise<Node | undefined>} */ (
      Promise.resolve(transformer(block, file, context, undefined))
    )
  }

  return new Promise(function (resolve, reject) {
    let settled = false

    /**
     * @param {Error | null | undefined} [error]
     * @param {Node | undefined} [output]
     */
    function next(error, output) {
      if (settled) {
        return
      }

      settled = true

      if (error) {
        reject(error)
      } else {
        resolve(output)
      }
    }

    try {
      /** @type {unknown} */
      const result = transformer(block, file, context, next)

      if (result && typeof result === 'object' && 'then' in result) {
        ;/** @type {Promise<unknown>} */ (result).then(
          function () {
            // A callback-style transformer normally settles through `next`;
            // a resolved promise without a `next` call is a no-op.
            if (!settled) {
              resolve(undefined)
            }
          },
          function (/** @type {Error} */ error) {
            if (!settled) {
              reject(error)
            }
          }
        )
      }
    } catch (error) {
      if (!settled) {
        reject(/** @type {Error} */ (error))
      }
    }
  })
}

/**
 * Collect the configured block transformer functions from a processor.
 *
 * The processor’s internal `trough` pipeline keeps its middleware in
 * closure, so instead of reaching into it, replay the recorded attachers on
 * a copied processor and keep the transformer functions they return.
 * Attachers are the same functions with the same options the real processor
 * froze with, so they yield the same transformers — without mutating the
 * processor being run.
 *
 * @param {Processor} processor
 * @returns {Array<BlockTransformFn>}
 */
function blockTransformersOf(processor) {
  /** @type {Array<BlockTransformFn>} */
  const transformers = []
  const copy = processor.copy()
  const pipeline = /** @type {Pipeline} */ (
    /** @type {unknown} */ (copy.transformers)
  )

  // Intercept every transformer registered on the copy’s trough pipeline.
  const originalUse = pipeline.use.bind(pipeline)

  pipeline.use = function (transformer) {
    transformers.push(transformer)
    return originalUse(transformer)
  }

  copy.freeze()

  // Restore not strictly needed (copy is discarded), but keep invariants tidy.
  pipeline.use = originalUse

  return transformers
}

/**
 * Create a `VFile`, optionally seeding its value from a resumed document.
 *
 * @param {Compatible | undefined} value
 * @param {string | undefined} [document]
 * @returns {VFileType}
 */
function vfileFrom(value, document) {
  const file = looksLikeAFile(value)
    ? /** @type {VFileType} */ (value)
    : new VFile(value)

  if (document !== undefined) {
    file.value = document
  }

  return file
}

/**
 * @param {unknown} value
 * @returns {value is VFileType}
 */
function looksLikeAFile(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'message' in value &&
    'messages' in value
  )
}

/**
 * @param {unknown} [value]
 * @returns {boolean}
 */
function looksLikeAValue(value) {
  return (
    typeof value === 'string' ||
    (typeof value === 'object' &&
      value !== null &&
      'byteLength' in value &&
      'byteOffset' in value)
  )
}

/**
 * Derive a stable document id from a file-like value.
 *
 * @param {Compatible | undefined} value
 * @returns {string}
 */
function idFor(value) {
  if (value && typeof value === 'object' && 'path' in value) {
    const path = /** @type {{path?: unknown}} */ (value).path

    if (typeof path === 'string' && path.length > 0) {
      return path
    }
  }

  return 'document'
}

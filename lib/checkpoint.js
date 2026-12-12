/**
 * @import {Node} from 'unist'
 * @import {VFile} from 'vfile'
 */

import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

/**
 * Persistent cancellation checkpoints for resumable streaming processing.
 *
 * A checkpoint records everything a new process needs to continue a
 * `parse → transform → stringify` pipeline without replaying already
 * completed work: the parsed prefix, the block boundary, and the stage that
 * comes next.
 *
 * Checkpoints are plain, serializable objects.
 * They are written through a {@linkcode CheckpointStore}, so the same code
 * works with an in-memory store (tests, single process) or a file store
 * (real cancellation across processes).
 */

/**
 * Version of the on-disk checkpoint format.
 *
 * Bumped when the shape of {@linkcode CheckpointData} changes in a way that
 * older data can’t be interpreted anymore.
 */
export const CHECKPOINT_VERSION = 1

/**
 * Lifecycle stages of a resumable processing run.
 *
 * *   `'parsed'` — the document is parsed; no block has been transformed yet.
 * *   `'running'` — transformers are running; {@linkcode CheckpointData.blockIndex}
 *     is the index of the first *not yet completed* block.
 * *   `'stringified'` — every block was transformed and compiled; only the
 *     final hand-off to the caller remains.
 * *   `'complete'` — the whole document was processed successfully.
 * *   `'failed'` — a bad (incomplete or malformed) block terminated this
 *     document; the checkpoint must not be resumed for it.
 *
 * @typedef {'parsed' | 'running' | 'stringified' | 'complete' | 'failed'} CheckpointState
 */

/**
 * Data captured in a checkpoint.
 *
 * The object is JSON-serializable: `tree` is a plain syntax tree and
 * `document` a string, so a checkpoint survives process boundaries.
 *
 * @typedef CheckpointData
 *   Data captured in a checkpoint.
 * @property {number} version
 *   Format version (see {@linkcode CHECKPOINT_VERSION}).
 * @property {string} documentId
 *   Stable identifier of the document this checkpoint belongs to.
 * @property {string} document
 *   Original document text, kept so a resumed process never re-parses input
 *   that was already parsed.
 * @property {CheckpointState} state
 *   Current lifecycle stage.
 * @property {Node} tree
 *   Syntax tree representing the fully parsed document and the transformed
 *   prefix.
 *   Completed blocks are stored on `tree.children`; the blocks at and after
 *   {@linkcode CheckpointData.blockIndex} are still their parsed shape.
 * @property {number} blockIndex
 *   Index of the first block that has not completed all transformers.
 * @property {string | undefined} [failureReason]
 *   Why the document failed (only set when `state` is `'failed'`).
 */

/**
 * Backend that persists checkpoint records.
 *
 * Implementations only deal with strings; serialization is handled by
 * {@linkcode Checkpoint}.
 * An in-memory ({@linkcode createMemoryStore}) and a file
 * ({@linkcode createFileStore}) implementation are provided.
 *
 * @typedef CheckpointStore
 *   Backend that persists checkpoint records.
 * @property {(id: string) => Promise<string | undefined>} load
 *   Read the raw serialized checkpoint for `id`, or `undefined` when absent.
 * @property {(id: string, data: string) => Promise<void>} save
 *   Persist the raw serialized checkpoint for `id`.
 * @property {(id: string) => Promise<void>} remove
 *   Remove the checkpoint for `id` (a no-op when absent).
 */

/**
 * Error thrown when a run is cooperatively canceled.
 *
 * The category is stable across processes: callers can branch on
 * `error.name === 'CanceledError'` (or `instanceof` in the same process).
 * The persisted {@linkcode Checkpoint} is attached at `error.checkpoint`.
 */
export class CanceledError extends Error {
  /**
   * @param {string} message
   * @param {Checkpoint} checkpoint
   */
  constructor(message, checkpoint) {
    super(message)
    /** @type {string} */
    this.name = 'CanceledError'
    /** @type {Checkpoint} */
    this.checkpoint = checkpoint
  }
}

/**
 * Error thrown when persisted checkpoint data can’t be interpreted
 * (unknown version, invalid JSON, or a structurally invalid record).
 */
export class CorruptedCheckpointError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    /** @type {string} */
    this.name = 'CorruptedCheckpointError'
  }
}

/**
 * Error thrown when a block can’t be processed completely.
 *
 * An incomplete block is one that a transformer cannot finish atomically.
 * It terminates the current document only: other documents keep processing.
 */
export class BadBlockError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    /** @type {string} */
    this.name = 'BadBlockError'
  }
}

/**
 * A checkpoint record with persistence support.
 */
export class Checkpoint {
  /**
   * Create a checkpoint from its serializable data.
   *
   * Prefer {@linkcode Checkpoint.create} for a fresh record and
   * {@linkcode Checkpoint.load} for reading one through a store.
   *
   * @param {CheckpointData} data
   */
  constructor(data) {
    /**
     * The checkpoint record.
     *
     * @type {CheckpointData}
     */
    this.data = data
  }

  /**
   * Create a fresh checkpoint right after parsing.
   *
   * @param {string} documentId
   *   Stable identifier of the document.
   * @param {string} document
   *   Original document text.
   * @param {Node} tree
   *   Parsed syntax tree.
   * @returns {Checkpoint}
   *   New checkpoint in the `'parsed'` state.
   */
  static create(documentId, document, tree) {
    return new Checkpoint({
      version: CHECKPOINT_VERSION,
      documentId,
      document,
      state: 'parsed',
      tree,
      blockIndex: 0
    })
  }

  /**
   * Load a checkpoint from a store.
   *
   * @param {CheckpointStore} store
   *   Backend to read from.
   * @param {string} id
   *   Document / checkpoint identifier.
   * @returns {Promise<Checkpoint | undefined>}
   *   The checkpoint, or `undefined` when the store has no record for `id`.
   * @throws {CorruptedCheckpointError}
   *   When the stored record can’t be interpreted.
   */
  static async load(store, id) {
    const raw = await store.load(id)

    if (raw === undefined) {
      return undefined
    }

    /** @type {unknown} */
    let parsed

    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      const cause = /** @type {Error} */ (error)
      throw new CorruptedCheckpointError(
        'Cannot read checkpoint `' +
          id +
          '`: invalid JSON (' +
          cause.message +
          ')'
      )
    }

    assertCheckpointData(parsed, id)
    return new Checkpoint(parsed)
  }

  /**
   * Persist the checkpoint through a store.
   *
   * @param {CheckpointStore} store
   *   Backend to write to.
   * @returns {Promise<void>}
   *   Nothing.
   */
  async save(store) {
    await store.save(this.data.documentId, JSON.stringify(this.data))
  }

  /**
   * Remove the checkpoint from a store.
   *
   * @param {CheckpointStore} store
   *   Backend to remove from.
   * @returns {Promise<void>}
   *   Nothing.
   */
  async remove(store) {
    await store.remove(this.data.documentId)
  }

  /**
   * Whether the document has terminated and must not be resumed.
   *
   * @returns {boolean}
   *   Whether `state` is `'failed'`.
   */
  get failed() {
    return this.data.state === 'failed'
  }

  /**
   * Whether the document was fully processed.
   *
   * @returns {boolean}
   *   Whether `state` is `'complete'`.
   */
  get complete() {
    return this.data.state === 'complete'
  }
}

/**
 * Create an in-memory checkpoint store.
 *
 * Records live in a `Map` and are lost when the process exits.
 * Useful for tests and for pipelines that only need cooperative cancellation
 * within one process.
 *
 * @returns {CheckpointStore}
 *   In-memory store.
 */
export function createMemoryStore() {
  /** @type {Map<string, string>} */
  const records = new Map()

  return {load, save, remove}

  /**
   * @param {string} id
   * @returns {Promise<string | undefined>}
   */
  async function load(id) {
    return records.get(id)
  }

  /**
   * @param {string} id
   * @param {string} data
   * @returns {Promise<void>}
   */
  async function save(id, data) {
    records.set(id, data)
  }

  /**
   * @param {string} id
   * @returns {Promise<void>}
   */
  async function remove(id) {
    records.delete(id)
  }
}

/**
 * Create a file-backed checkpoint store.
 *
 * Each checkpoint is written to `<directory>/<id>.checkpoint.json` and read
 * back in another process, which is what makes cancellation recoverable
 * across process boundaries.
 *
 * Writes are atomic: data goes to a temporary file which is then renamed
 * over the destination, so a crash mid-write can’t leave a half-written
 * record behind.
 *
 * @param {string} directory
 *   Directory to store checkpoint files in; created when missing.
 * @returns {CheckpointStore}
 *   File-backed store.
 */
export function createFileStore(directory) {
  return {load, save, remove}

  /**
   * @param {string} id
   * @returns {Promise<string | undefined>}
   */
  async function load(id) {
    const target = path.join(directory, id + '.checkpoint.json')

    try {
      return await readFile(target, 'utf8')
    } catch (error) {
      const exception = /** @type {NodeJS.ErrnoException} */ (error)

      if (exception.code === 'ENOENT') {
        return undefined
      }

      throw exception
    }
  }

  /**
   * @param {string} id
   * @param {string} data
   * @returns {Promise<void>}
   */
  async function save(id, data) {
    await mkdir(directory, {recursive: true})

    const target = path.join(directory, id + '.checkpoint.json')
    const temporary = path.join(
      directory,
      '.' +
        id +
        '.checkpoint.' +
        process.pid +
        '.' +
        Math.random().toString(36).slice(2) +
        '.tmp'
    )

    await writeFile(temporary, data)
    await rename(temporary, target)
  }

  /**
   * @param {string} id
   * @returns {Promise<void>}
   */
  async function remove(id) {
    const target = path.join(directory, id + '.checkpoint.json')

    try {
      await rm(target)
    } catch (error) {
      const exception = /** @type {NodeJS.ErrnoException} */ (error)

      if (exception.code !== 'ENOENT') {
        throw exception
      }
    }
  }
}

/**
 * Validate that a value is a well-formed checkpoint record.
 *
 * @param {unknown} value
 *   Value to check.
 * @param {string} id
 *   Checkpoint id, used in error messages.
 * @returns {asserts value is CheckpointData}
 */
function assertCheckpointData(value, id) {
  const prefix = 'Cannot read checkpoint `' + id + '`:'

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CorruptedCheckpointError(prefix + ' expected an object')
  }

  const record = /** @type {Record<string, unknown>} */ (value)

  if (record.version !== CHECKPOINT_VERSION) {
    throw new CorruptedCheckpointError(
      prefix + ' unsupported version `' + String(record.version) + '`'
    )
  }

  if (typeof record.documentId !== 'string') {
    throw new CorruptedCheckpointError(prefix + ' missing `documentId`')
  }

  if (typeof record.document !== 'string') {
    throw new CorruptedCheckpointError(prefix + ' missing `document`')
  }

  if (
    record.state !== 'parsed' &&
    record.state !== 'running' &&
    record.state !== 'stringified' &&
    record.state !== 'complete' &&
    record.state !== 'failed'
  ) {
    throw new CorruptedCheckpointError(
      prefix + ' invalid state `' + String(record.state) + '`'
    )
  }

  if (!record.tree || typeof record.tree !== 'object') {
    throw new CorruptedCheckpointError(prefix + ' missing `tree`')
  }

  if (typeof record.blockIndex !== 'number' || record.blockIndex < 0) {
    throw new CorruptedCheckpointError(prefix + ' invalid `blockIndex`')
  }

  if (
    record.failureReason !== undefined &&
    typeof record.failureReason !== 'string'
  ) {
    throw new CorruptedCheckpointError(prefix + ' invalid `failureReason`')
  }
}

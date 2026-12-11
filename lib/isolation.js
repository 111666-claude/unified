/**
 * Failure isolation for one document processing attempt.
 *
 * Stages of a processor are untrusted boundaries: a parser, transformer, or
 * compiler may mutate the caller-owned {@linkcode VFile} (its `value`,
 * `messages`, positions, or custom data) and only then throw. A transaction
 * snapshots the file before the chain runs and restores the exact observable
 * state on failure, so a failed document never leaves partial values,
 * diagnostics, or positions behind and a later attempt (or the next document)
 * cannot reuse failure state.
 *
 * The file instance itself is never replaced: stages keep receiving the same
 * object identity, which preserves the existing processor contract.
 */

/**
 * Stable identifier of a phase in the processing chain.
 *
 * @type {'parse'}
 */
export const STAGE_PARSE = 'parse'

/**
 * Safety validation phase (`Processor#validator`), running after parsing and
 * before transformers.
 *
 * @type {'validate'}
 */
export const STAGE_VALIDATE = 'validate'

/**
 * Transformation (run) phase.
 *
 * @type {'transform'}
 */
export const STAGE_TRANSFORM = 'transform'

/**
 * Compilation (stringify) phase.
 *
 * @type {'compile'}
 */
export const STAGE_COMPILE = 'compile'

/**
 * One of the stable processing phase identifiers.
 *
 * @typedef {'parse' | 'validate' | 'transform' | 'compile'} Stage
 */

const own = {}.hasOwnProperty

/**
 * @typedef {object} PropertyRecord
 *   Snapshot of one own property of a file.
 * @property {unknown} reference
 *   The value the property held when the transaction started (identity for
 *   containers).
 * @property {unknown} snapshot
 *   A detached structural copy of that value, used to restore nested state.
 */

/**
 * @typedef {object} FileTransaction
 *   A rollback handle for one processing attempt.
 * @property {() => void} rollback
 *   Restore the file to its state when the transaction was created. Call at
 *   most once; later calls are no-ops.
 */

/**
 * Create a transactional snapshot of `file`.
 *
 * Every own enumerable string-keyed property is captured. Containers are
 * structurally copied so in-place mutations (`messages.push(...)`,
 * `data.x = ...`, editing a message position) are undone as well as
 * reassignments (`file.value = partial`).
 *
 * @param {object} file
 *   Caller-owned file to isolate (typically a `VFile`).
 * @returns {FileTransaction}
 *   Transaction with a `rollback` function.
 */
export function createFileTransaction(file) {
  const recordFile = /** @type {Record<string, unknown>} */ (file)
  /** @type {Map<string, PropertyRecord>} */
  const records = new Map()

  for (const key of Object.keys(recordFile)) {
    const value = recordFile[key]
    records.set(key, {reference: value, snapshot: snapshotValue(value)})
  }

  let rolledBack = false

  return {
    rollback() {
      if (rolledBack) {
        return
      }

      rolledBack = true

      // Drop properties the failed attempt introduced (for example a custom
      // marker written onto the file).
      for (const key of Object.keys(recordFile)) {
        if (!records.has(key)) {
          delete recordFile[key]
        }
      }

      for (const [key, record] of records) {
        const current = recordFile[key]

        if (
          current === record.reference &&
          current instanceof Uint8Array &&
          record.snapshot instanceof Uint8Array
        ) {
          // Binary `file.value` mutated in place: copy the captured bytes back.
          current.set(record.snapshot)
        } else if (current === record.reference && isObject(current)) {
          // The stage mutated the original container in place: restore onto the
          // same object/array so references held by the caller stay valid.
          restoreInto(current, record.snapshot)
        } else {
          // The property was reassigned (or held a primitive): put the captured
          // value back. `snapshot` is already a detached copy.
          recordFile[key] = record.snapshot
        }
      }
    }
  }
}

/**
 * Annotate `error` with the stage at which the chain failed.
 *
 * The original error (identity and message) is returned unchanged apart from
 * the added `stage` field, so existing `assert.throws`/identity contracts and
 * error messages keep working while stage categories stay distinguishable.
 *
 * @param {unknown} error
 *   Error raised, returned, rejected, or passed to a callback by a stage.
 * @param {Stage} stage
 *   Phase where the failure occurred.
 * @returns {unknown}
 *   The same error, annotated when it is an object.
 */
export function markStage(error, stage) {
  if (isObject(error)) {
    ;/** @type {Record<string, unknown>} */ (error).stage = stage
  }

  return error
}

/**
 * Read the stage marker attached by {@linkcode markStage}.
 *
 * @param {unknown} error
 *   Any value thrown or forwarded as an error.
 * @returns {Stage | undefined}
 *   Stable stage identifier, or `undefined` when the error was not tagged.
 */
export function getErrorStage(error) {
  if (isObject(error)) {
    const stage = /** @type {Record<string, unknown>} */ (error).stage
    if (isStage(stage)) {
      return stage
    }
  }

  return undefined
}

/**
 * Whether `value` is a stage identifier.
 *
 * @param {unknown} value
 * @returns {value is Stage}
 */
function isStage(value) {
  return (
    value === STAGE_PARSE ||
    value === STAGE_VALIDATE ||
    value === STAGE_TRANSFORM ||
    value === STAGE_COMPILE
  )
}

/**
 * Whether `value` is thenable (a promise-like asynchronous result).
 *
 * @param {unknown} value
 * @returns {value is PromiseLike<unknown>}
 */
export function isPromiseLike(value) {
  return (
    (isObject(value) || typeof value === 'function') &&
    typeof (/** @type {Record<string, unknown>} */ (value).then) === 'function'
  )
}

/**
 * Create a detached structural snapshot of a file property value.
 *
 * Primitive values are returned as-is (strings are immutable). Arrays,
 * plain objects, class instances (such as `VFileMessage`), dates, and
 * `Uint8Array` values are copied so later in-place mutation cannot corrupt
 * the snapshot.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function snapshotValue(value) {
  if (!isObject(value)) {
    return value
  }

  if (Array.isArray(value)) {
    return /** @type {Array<unknown>} */ (value).map(function (item) {
      return snapshotValue(item)
    })
  }

  if (value instanceof Date) {
    return new Date(value.getTime())
  }

  if (value instanceof Uint8Array) {
    return new Uint8Array(value)
  }

  /** @type {Record<string, unknown>} */
  const source = /** @type {Record<string, unknown>} */ (value)
  /** @type {Record<string, unknown>} */
  const copy = {}

  for (const key of Object.keys(source)) {
    copy[key] = snapshotValue(source[key])
  }

  return copy
}

/**
 * Restore snapshot data into a container that was mutated in place.
 *
 * Arrays are cleared and refilled; objects keep their identity while removed
 * keys are deleted and captured keys are written back.
 *
 * @param {object} target
 *   Live container to restore.
 * @param {unknown} saved
 *   Structural snapshot to restore from.
 * @returns {undefined}
 */
function restoreInto(target, saved) {
  if (Array.isArray(target) && Array.isArray(saved)) {
    const targetArray = /** @type {Array<unknown>} */ (target)
    const savedArray = /** @type {Array<unknown>} */ (saved)

    targetArray.length = 0
    for (const item of savedArray) {
      targetArray.push(item)
    }

    return
  }

  if (isObject(saved) && !Array.isArray(saved)) {
    const live = /** @type {Record<string, unknown>} */ (target)
    const snapshot = /** @type {Record<string, unknown>} */ (saved)

    for (const key of Object.keys(live)) {
      if (!own.call(snapshot, key)) {
        delete live[key]
      }
    }

    for (const key of Object.keys(snapshot)) {
      live[key] = snapshot[key]
    }
  }
}

/**
 * Whether `value` is a non-null object (including functions are excluded).
 *
 * @param {unknown} value
 * @returns {value is object}
 */
function isObject(value) {
  return value !== null && typeof value === 'object'
}

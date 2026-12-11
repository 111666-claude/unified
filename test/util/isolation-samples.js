/**
 * Fixed, deterministic samples for the failure-isolation tests.
 *
 * Each failing stage behaves like an *untrusted* stage: before failing it
 * writes partial content into the caller-owned `VFile` — a partial `value`,
 * a diagnostic `message` that carries a `position`, and a private `data`
 * marker. The same file instance is shared with the caller, so these writes
 * are exactly the contamination the per-attempt transaction must roll back.
 *
 * The samples are intentionally framework-free: they only use the processor
 * contract (`parser(document, file)`, `transformer(tree, file)`,
 * `compiler(tree, file)`, `validator(tree, file)`).
 *
 * @import {Node} from 'unist'
 * @import {VFile} from 'vfile'
 */

/**
 * Original document used by the stage-failure samples.
 */
export const SAMPLE_DOCUMENT = 'fixed-sample-document'

/**
 * Document that the correction retry writes into the same file.
 */
export const CORRECTED_DOCUMENT = 'fixed-sample-document-corrected'

/**
 * Document value that triggers the scripted parser failure.
 */
export const BAD_DOCUMENT = 'fixed-bad-document'

/**
 * Document value that the safety validator rejects.
 */
export const UNSAFE_DOCUMENT = 'fixed-unsafe-document'

/**
 * Document value accepted by the safety validator after correction.
 */
export const SAFE_DOCUMENT = 'fixed-safe-document'

/**
 * Partial values written by each untrusted stage before it fails.
 */
export const PARTIAL_VALUES = {
  parse: 'partial-value-written-by-parser',
  validate: 'partial-value-written-by-validator',
  transform: 'partial-value-written-by-transformer',
  compile: 'partial-value-written-by-compiler'
}

/**
 * Fixed position attached to the leaked diagnostic message.
 *
 * @type {import('unist').Position}
 */
export const DIAGNOSTIC_POSITION = {
  start: {line: 1, column: 1, offset: 0},
  end: {line: 1, column: 9, offset: 8}
}

/**
 * Stable, distinct messages for the four failure categories.
 */
export const STAGE_ERROR_MESSAGES = {
  parse: 'fixed parse-stage failure',
  validate: 'fixed safety-validation failure',
  transform: 'fixed transform-stage failure',
  compile: 'fixed compile-stage failure'
}

/**
 * Shared call counters for one processor under test.
 *
 * @typedef {object} ChainCalls
 * @property {number} parse
 * @property {number} validate
 * @property {number} transform
 * @property {number} compile
 */

/**
 * Create an empty call counter.
 *
 * @returns {ChainCalls}
 */
export function createCalls() {
  return {parse: 0, validate: 0, transform: 0, compile: 0}
}

/**
 * Write partial state onto `file` the way an untrusted stage would.
 *
 * This mutates the three channels the isolation contract protects:
 * `value` (partial document), `messages` (a positioned diagnostic), and
 * `data` (a private marker).
 *
 * @param {VFile} file
 *   Caller-owned file passed to the stage.
 * @param {'parse' | 'validate' | 'transform' | 'compile'} stage
 *   Stage writing the partial state.
 * @returns {VFile}
 *   The same file (for convenience).
 */
export function contaminateFile(file, stage) {
  file.value = PARTIAL_VALUES[stage]
  file.data.partialStage = stage
  file.message(
    'fixed ' + stage + ' diagnostic before failure',
    DIAGNOSTIC_POSITION,
    'isolation-samples:' + stage
  )

  return file
}

/**
 * Fixed parser sample that always fails at the parse phase after contaminating
 * the caller file.
 *
 * @param {ChainCalls} [calls]
 *   Counter incremented on every call.
 * @returns {(document: string, file: VFile) => Node}
 *   Parser.
 */
export function failingParser(calls = createCalls()) {
  return function (document, file) {
    calls.parse += 1
    contaminateFile(file, 'parse')
    throw new Error(STAGE_ERROR_MESSAGES.parse)
  }
}

/**
 * Fixed transformer sample that always fails at the transform phase after
 * contaminating the caller file.
 *
 * @param {ChainCalls} [calls]
 *   Counter incremented on every call.
 * @returns {(tree: Node, file: VFile) => void}
 *   Transformer (throwing).
 */
export function failingTransformer(calls = createCalls()) {
  return function (tree, file) {
    calls.transform += 1
    contaminateFile(file, 'transform')
    throw new Error(STAGE_ERROR_MESSAGES.transform)
  }
}

/**
 * Fixed compiler sample that always fails at the compile phase after
 * contaminating the caller file.
 *
 * @param {ChainCalls} [calls]
 *   Counter incremented on every call.
 * @returns {(tree: Node, file: VFile) => string}
 *   Compiler (throwing).
 */
export function failingCompiler(calls = createCalls()) {
  return function (tree, file) {
    calls.compile += 1
    contaminateFile(file, 'compile')
    throw new Error(STAGE_ERROR_MESSAGES.compile)
  }
}

/**
 * Parser that succeeds for every document except {@linkcode BAD_DOCUMENT},
 * for which it contaminates the file and fails — modeling a source file that
 * is corrected in place and reprocessed with the same processor.
 *
 * @param {ChainCalls} [calls]
 *   Counter incremented on every call.
 * @returns {(document: string, file: VFile) => Node}
 *   Scripted parser.
 */
export function correctionParser(calls = createCalls()) {
  return function (document, file) {
    calls.parse += 1

    if (document === BAD_DOCUMENT) {
      contaminateFile(file, 'parse')
      throw new Error(STAGE_ERROR_MESSAGES.parse)
    }

    return /** @type {Node} */ ({type: 'text', value: document})
  }
}

/**
 * Safety-validator sample used by the chain tests.
 *
 * It records every invocation (with the file value it observed) and enforces
 * one fixed rule: documents equal to {@linkcode UNSAFE_DOCUMENT} are rejected
 * after contaminating the file, proving the `validate` phase is isolated too.
 *
 * @typedef {object} ValidatorRecord
 * @property {number} count
 * @property {Array<{value: unknown, treeType: string}>} observations
 *
 * @param {ChainCalls} [calls]
 *   Counter incremented on every invocation.
 * @returns {((tree: Node, file: VFile) => void) & {record: ValidatorRecord}}
 *   Validator with an attached `record` spy.
 */
export function safetyValidator(calls = createCalls()) {
  /** @type {ValidatorRecord} */
  const record = {count: 0, observations: []}

  /**
   * @param {Node} tree
   * @param {VFile} file
   * @returns {void}
   */
  function validateSample(tree, file) {
    calls.validate += 1
    record.count += 1
    record.observations.push({value: file.value, treeType: tree.type})

    if (file.value === UNSAFE_DOCUMENT) {
      contaminateFile(file, 'validate')
      throw new Error(STAGE_ERROR_MESSAGES.validate)
    }
  }

  return Object.assign(validateSample, {record})
}

/**
 * Minimal successful parser used by the fixed chains.
 *
 * @param {ChainCalls} [calls]
 * @returns {(document: string) => Node}
 */
export function simpleSampleParser(calls = createCalls()) {
  return function (document) {
    calls.parse += 1
    return /** @type {Node} */ ({type: 'text', value: document})
  }
}

/**
 * Minimal identity compiler used by the fixed chains.
 *
 * @param {ChainCalls} [calls]
 * @returns {(tree: Node) => string}
 */
export function simpleSampleCompiler(calls = createCalls()) {
  return function (tree) {
    calls.compile += 1
    return 'value' in tree && typeof tree.value === 'string' ? tree.value : ''
  }
}

/**
 * Counting identity transformer.
 *
 * @param {ChainCalls} [calls]
 * @returns {(tree: Node) => Node}
 */
export function countingTransformer(calls = createCalls()) {
  return function (tree) {
    calls.transform += 1
    return tree
  }
}

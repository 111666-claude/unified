/**
 * @import {Node, Parent} from 'unist'
 * @import {VFile} from 'vfile'
 */

// Make references to the above types visible in VS Code.
''

/**
 * A word block produced by {@linkcode blockParser}.
 *
 * @typedef {Node & {value: string, index: number}} WordBlock
 */

/**
 * Root tree whose children are word blocks.
 *
 * @typedef {Parent & {children: Array<WordBlock>}} BlockRoot
 */

/**
 * Context passed to every block transformer invocation.
 *
 * @typedef BlockContext
 * @property {number} blockIndex
 *   Zero-based index of the current block.
 * @property {number} blockCount
 *   Total number of blocks.
 * @property {string} documentId
 *   Identifier of the document.
 * @property {() => void} cancel
 *   Request cancellation after the current block.
 */

/**
 * Parse whitespace-separated words into one block per word.
 *
 * Each child of the returned root is a **block** for resumable processing:
 * transformers run on them one at a time, so block boundaries are explicit
 * and checkpoints can commit between them.
 *
 * @param {string} value
 * @returns {BlockRoot}
 */
export function blockParser(value) {
  return /** @type {BlockRoot} */ ({
    type: 'root',
    children: value
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(function (word, index) {
        return {type: 'word', value: word, index}
      })
  })
}

/**
 * Compile blocks back to a deterministic string joined by `|`.
 *
 * @param {Node} node
 * @returns {string}
 */
export function blockCompiler(node) {
  const root = /** @type {BlockRoot} */ (/** @type {unknown} */ (node))
  return root.children
    .map(function (child) {
      return 'value' in child ? String(child.value) : ''
    })
    .join('|')
}

/**
 * Create a transformer that upper-cases every block it visits and records the
 * indices it saw, in order.
 *
 * The recorded order is the key evidence for equivalence: a resumed run must
 * visit each block exactly once, in the same order as a one-shot run.
 *
 * @param {Array<number>} visited
 * @returns {(block: WordBlock, file: VFile, context: BlockContext) => undefined}
 */
export function upperCaseTransformer(visited) {
  return function (block, _file, context) {
    visited.push(context.blockIndex)

    if ('value' in block && typeof block.value === 'string') {
      block.value = block.value.toUpperCase()
    }
  }
}

/**
 * Create a transformer that requests cancellation once it reaches the block
 * at `blockIndex`.
 *
 * @param {number} blockIndex
 * @returns {(block: WordBlock, file: VFile, context: BlockContext) => undefined}
 */
export function cancelAtTransformer(blockIndex) {
  return function (_block, _file, context) {
    if (context.blockIndex === blockIndex) {
      context.cancel()
    }
  }
}

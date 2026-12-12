/**
 * Helper driven by `test/resumable.js` in a separate Node process.
 *
 * It deliberately only talks to the file-backed checkpoint store, so the
 * parent process can prove cancellation state really crosses a process
 * boundary.
 *
 * Usage:
 *   resume-helper.js <dir> <document> <cancel|resume> [cancelBlock]
 *
 * It prints a single JSON object on stdout:
 *   {status: 'canceled', errorName, blockIndex} or {status: 'done', value}.
 */

/**
 * @import {Plugin} from 'unified'
 * @import {VFile} from 'vfile'
 * @import {BlockContext, WordBlock} from './block.js'
 */

import process from 'node:process'
import {unified} from '../../index.js'
import {
  BadBlockError,
  CanceledError,
  createFileStore
} from '../../lib/checkpoint.js'
import {processResumable} from '../../lib/resumable.js'
import {blockCompiler, blockParser, upperCaseTransformer} from './block.js'

const [directory, document, mode, cancelBlockRaw] = process.argv.slice(2)
const cancelBlock =
  cancelBlockRaw === undefined ? undefined : Number(cancelBlockRaw)

const processor = unified()
processor.parser = blockParser
processor.compiler = blockCompiler
processor.use(
  /** @type {Plugin} */ (
    function () {
      const upperCase = upperCaseTransformer([])

      return /** @type {any} */ (
        function (
          /** @type {WordBlock} */ block,
          /** @type {VFile} */ file,
          /** @type {BlockContext} */ context
        ) {
          upperCase(block, file, context)

          if (mode === 'cancel' && context.blockIndex === cancelBlock) {
            context.cancel()
          }
        }
      )
    }
  )
)

const store = createFileStore(directory)

try {
  const file = await processResumable(processor, document, {
    store,
    documentId: 'doc'
  })
  process.stdout.write(JSON.stringify({status: 'done', value: String(file)}))
} catch (error) {
  if (error instanceof CanceledError) {
    process.stdout.write(
      JSON.stringify({
        status: 'canceled',
        errorName: error.name,
        blockIndex: error.checkpoint.data.blockIndex
      })
    )
  } else if (error instanceof BadBlockError) {
    process.stdout.write(
      JSON.stringify({status: 'bad-block', errorName: error.name})
    )
  } else {
    const exception = /** @type {Error} */ (error)
    process.stdout.write(
      JSON.stringify({status: 'error', errorName: exception.name})
    )
    process.exitCode = 1
  }
}

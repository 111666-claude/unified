/**
 * @import {Compatible, Value, VFile} from 'vfile'
 */

import {ok as assert} from 'devlop'
import {VFile as VFileClass} from 'vfile'

/**
 * A slice of a document.
 *
 * A `string` is decoded UTF-16 text (chunk boundaries may split a surrogate
 * pair, which plain concatenation restores). A `Uint8Array` (including a
 * Node `Buffer`) is raw UTF-8 bytes; a multibyte sequence split across byte
 * chunks is carried until the next chunk completes it.
 *
 * @typedef {string | Uint8Array} Chunk
 */

/**
 * A Node-style readable stream or event emitter yielding chunks.
 *
 * @typedef {Object} ChunkEmitter
 * @property {Function} on
 *   Register an `data`/`end`/`error` listener.
 */

/**
 * Anything that yields {@linkcode Chunk} values.
 *
 * @typedef {Chunk | Array<Chunk> | Iterable<Chunk> | AsyncIterable<Chunk> | ChunkEmitter} ChunkSource
 */

/**
 * Callback for the asynchronous `process` entry used by stream adapters.
 *
 * @callback StreamProcessCallback
 * @param {Error | undefined} [error]
 *   Fatal error, if any.
 * @param {VFile | undefined} [file]
 *   Processed file, on success.
 * @returns {undefined}
 *   Nothing.
 */

/**
 * The subset of the unified `Processor` surface required by the streaming
 * entry.
 *
 * Declared structurally (instead of importing `Processor` from `./index.js`)
 * so this module has no type-level cycle with the processor module and every
 * parameter is concretely typed.
 *
 * @typedef {Object} StreamProcessorLike
 * @property {(file?: Compatible) => VFile} processSync
 *   Synchronous whole-document processing (the compatibility entry point).
 * @property {(file: Compatible, done?: StreamProcessCallback) => unknown} process
 *   Asynchronous processing, optionally with a completion callback.
 */

/**
 * Counters and the current state of a {@linkcode StreamSession}.
 *
 * @typedef {Object} StreamStats
 * @property {'open' | 'ended' | 'failed'} status
 *   Whether the session is still accepting chunks, finished, or its terminal
 *   processing failed.
 * @property {number} chunksWritten
 *   Number of chunks handed to `write`.
 * @property {number} bytesReceived
 *   UTF-8 bytes represented by all received chunks (string chunks are counted
 *   as their UTF-8 encoding).
 * @property {number} pendingBytes
 *   UTF-8 bytes currently held in the uncommitted boundary buffer, including
 *   a partial UTF-8 sequence carried by the decoder.
 * @property {number} highWaterMarkBytes
 *   Largest {@linkcode StreamStats.pendingBytes} observed after a write.
 * @property {number} committedBytes
 *   UTF-8 bytes already moved into the assembled document.
 * @property {number} maxPendingBytes
 *   Configured upper bound for {@linkcode StreamStats.pendingBytes}.
 * @property {number} overflowCount
 *   Number of times an over-long incomplete token had to be force-committed
 *   to honor the buffer bound.
 */

/**
 * Options for {@linkcode StreamSession}.
 *
 * @typedef {Object} StreamSessionOptions
 * @property {number | undefined} [maxPendingBytes]
 *   Maximum number of UTF-8 bytes kept in the uncommitted boundary buffer
 *   (default: `4096`, i.e. 4 KiB). The buffer is drained as soon as a trailing
 *   incomplete token reaches the bound, so the observable pending buffer never
 *   exceeds it. Data is deferred, never dropped.
 * @property {number | undefined} [maxBuffer]
 *   Alias for `maxPendingBytes` (Node-stream naming).
 * @property {number | undefined} [bufferSize]
 *   Alias for `maxPendingBytes`.
 * @property {number | undefined} [highWaterMark]
 *   Alias for `maxPendingBytes`.
 * @property {boolean | undefined} [tagFraming]
 *   Hold back a trailing, not-yet-closed markup tag (a `<…` tail without a
 *   following `>`) across chunks so a tag split at a chunk boundary keeps its
 *   continuation position (default: `true`). This only delays text; the
 *   assembled document is always exactly the concatenation of the chunks.
 * @property {Compatible | undefined} [file]
 *   Optional file context (a `VFile` or options object) passed to the
 *   processor. Its `value` is replaced with the document assembled from the
 *   chunks.
 * @property {((stats: StreamStats) => void) | undefined} [onStats]
 *   Called with a snapshot after every `write`.
 */

/**
 * Minimal event emitter used by {@linkcode createStream}.
 *
 * It is intentionally dependency-free so that `unified` keeps working in
 * browser/bundler environments (the core package must not import Node
 * built-ins).
 */
class MiniEmitter {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map()
  }

  /**
   * @param {string} event
   * @param {Function} listener
   * @returns {this}
   */
  on(event, listener) {
    return this.addListener(event, listener)
  }

  /**
   * @param {string} event
   * @param {Function} listener
   * @returns {this}
   */
  addListener(event, listener) {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }

    set.add(listener)
    return this
  }

  /**
   * @param {string} event
   * @param {Function} listener
   * @returns {this}
   */
  once(event, listener) {
    /**
     * @param  {...unknown} arguments_
     * @returns {undefined}
     */
    const wrapper = (...arguments_) => {
      this.off(event, wrapper)
      listener(...arguments_)
    }

    this.on(event, wrapper)
    return this
  }

  /**
   * @param {string} event
   * @param {Function} listener
   * @returns {this}
   */
  off(event, listener) {
    const set = this.listeners.get(event)
    if (set) {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(event)
    }

    return this
  }

  /**
   * @param {string} event
   * @param {Function} listener
   * @returns {this}
   */
  removeListener(event, listener) {
    return this.off(event, listener)
  }

  /**
   * @param {string} event
   * @param {...unknown} arguments_
   * @returns {boolean}
   */
  emit(event, ...arguments_) {
    const set = this.listeners.get(event)
    if (!set || set.size === 0) return false
    for (const listener of Array.from(set)) {
      listener(...arguments_)
    }

    return true
  }

  /**
   * @param {string} event
   * @returns {number}
   */
  listenerCount(event) {
    return this.listeners.get(event)?.size ?? 0
  }
}

/**
 * Incremental UTF-8 decoder.
 *
 * Only the trailing bytes of a truncated multibyte sequence are retained
 * (at most three bytes), so chunk boundaries that split a UTF-8 character
 * lose no continuation position.
 */
class Utf8Decoder {
  constructor() {
    /**
     * Pending bytes of one incomplete leading sequence (1–3 bytes).
     *
     * @type {Array<number>}
     */
    this.carry = []
  }

  /**
   * Decode one chunk, carrying an incomplete trailing sequence.
   *
   * @param {Uint8Array} chunk
   * @returns {string}
   */
  decode(chunk) {
    const bytes = chunk
    /** @type {Array<string>} */
    const output = []
    let index = 0

    // Complete a sequence whose lead bytes were carried from the previous
    // chunk.
    if (this.carry.length > 0) {
      const needed = sequenceLength(this.carry[0])
      while (this.carry.length < needed && index < bytes.length) {
        this.carry.push(bytes[index++])
      }

      if (this.carry.length < needed) {
        // The chunk ended before the sequence was complete; all of its bytes
        // are now part of the carry.
        return ''
      }

      if (isValidSequence(this.carry)) {
        output.push(String.fromCodePoint(decodeCodePoint(this.carry)))
      } else {
        output.push('�')
      }

      this.carry = []
    }

    while (index < bytes.length) {
      const byte = bytes[index]

      if (byte < 0x80) {
        output.push(String.fromCodePoint(byte))
        index++
        continue
      }

      const needed = sequenceLength(byte)

      if (needed === 0) {
        // Unexpected continuation byte or invalid lead.
        output.push('�')
        index++
        continue
      }

      if (index + needed > bytes.length) {
        // A multibyte sequence is split at the chunk boundary.
        this.carry = Array.from(bytes.subarray(index))
        break
      }

      const sequence = Array.from(bytes.subarray(index, index + needed))
      if (isValidSequence(sequence)) {
        output.push(String.fromCodePoint(decodeCodePoint(sequence)))
      } else {
        output.push('�')
      }

      index += needed
    }

    return output.join('')
  }

  /**
   * Flush any carried bytes at end of input.
   *
   * A truncated sequence at the very end is replaced with U+FFFD, matching
   * the WHATWG `TextDecoder` default.
   *
   * @returns {string}
   */
  flush() {
    if (this.carry.length === 0) return ''
    this.carry = []
    return '�'
  }
}

/**
 * A bounded, boundary-safe session that streams one document into a unified
 * processor.
 *
 * Feed chunks with {@linkcode StreamSession.write}; the session stitches
 * cross-chunk UTF-8 sequences and defers a trailing half-tag in a bounded
 * pending buffer. Call {@linkcode StreamSession.end} to assemble the exact
 * original document and run the processor's synchronous pipeline — the same
 * code path as `processor.processSync`, so the result and the first parse
 * error position are identical to the whole-input entry.
 *
 * A session represents exactly one document. After a failure, create a new
 * session (or call {@linkcode streamProcess} again) on the same processor to
 * process an independent document; the processor is stateless across calls
 * once frozen.
 */
export class StreamSession {
  /**
   * @param {StreamProcessorLike} processor
   *   Processor to run the assembled document through.
   * @param {StreamSessionOptions} [options]
   *   Options (optional).
   */
  constructor(processor, options) {
    /** @type {StreamProcessorLike} */
    this.processor = processor

    const configured =
      options?.maxPendingBytes ??
      options?.maxBuffer ??
      options?.bufferSize ??
      options?.highWaterMark ??
      DEFAULT_MAX_PENDING_BYTES

    if (
      typeof configured !== 'number' ||
      !Number.isFinite(configured) ||
      !Number.isInteger(configured) ||
      configured <= 0
    ) {
      throw new TypeError(
        'Expected `maxPendingBytes` to be a positive integer, got `' +
          String(configured) +
          '`'
      )
    }

    /**
     * Bound for the uncommitted boundary buffer, in UTF-8 bytes.
     *
     * @type {number}
     */
    this.maxPendingBytes = configured

    /**
     * Whether trailing incomplete tags are held across chunks.
     *
     * @type {boolean}
     */
    this.tagFraming = options?.tagFraming ?? true

    /**
     * Optional file context.
     *
     * @type {Compatible | undefined}
     */
    this.fileOption = options?.file

    /**
     * Stats callback.
     *
     * @type {((stats: StreamStats) => void) | undefined}
     */
    this.onStats = options?.onStats

    /**
     * Decoder carrying split UTF-8 sequences.
     *
     * @type {Utf8Decoder}
     */
    this.decoder = new Utf8Decoder()

    /**
     * Committed decoded text pieces. The assembled document is their join
     * plus the final pending tail.
     *
     * @type {Array<string>}
     */
    this.parts = []

    /**
     * Uncommitted decoded tail: a possible half-tag held across chunks.
     *
     * @type {string}
     */
    this.pendingText = ''

    /** @type {'open' | 'ended' | 'failed'} */
    this.status = 'open'

    /** @type {boolean} */
    this.finalized = false

    /** @type {number} */
    this.chunksWritten = 0

    /** @type {number} */
    this.bytesReceived = 0

    /** @type {number} */
    this.committedBytes = 0

    /** @type {number} */
    this.highWaterMarkBytes = 0

    /** @type {number} */
    this.overflowCount = 0
  }

  /**
   * Number of UTF-8 bytes in the uncommitted boundary buffer, including the
   * decoder's carried partial sequence.
   *
   * @returns {number}
   */
  get pendingBytes() {
    return utf8ByteLength(this.pendingText) + this.decoder.carry.length
  }

  /**
   * Alias for {@linkcode StreamSession.pendingBytes}.
   *
   * @returns {number}
   */
  get bufferedBytes() {
    return this.pendingBytes
  }

  /**
   * Snapshot of the session counters.
   *
   * @returns {StreamStats}
   */
  stats() {
    return {
      status: this.status,
      chunksWritten: this.chunksWritten,
      bytesReceived: this.bytesReceived,
      pendingBytes: this.pendingBytes,
      highWaterMarkBytes: this.highWaterMarkBytes,
      committedBytes: this.committedBytes,
      maxPendingBytes: this.maxPendingBytes,
      overflowCount: this.overflowCount
    }
  }

  /**
   * Feed one chunk of the document.
   *
   * @param {Chunk | null | undefined} [chunk]
   *   Text or UTF-8 bytes.
   * @param {string} [encoding]
   *   Encoding of a byte chunk other than UTF-8 (optional; UTF-8 is used by
   *   default and is the only encoding with cross-chunk carry).
   * @returns {this}
   *   The session (for chaining).
   */
  write(chunk, encoding) {
    if (this.finalized || this.status !== 'open') {
      throw new Error('Cannot `write` to a `StreamSession` after `end`')
    }

    if (chunk === null || chunk === undefined) {
      return this
    }

    if (typeof chunk === 'string') {
      this.bytesReceived += utf8ByteLength(chunk)
      this.ingest(chunk)
    } else if (isUint8Array(chunk)) {
      this.bytesReceived += chunk.byteLength

      if (
        encoding === undefined ||
        encoding === 'utf8' ||
        // Accept the common hyphenated label as well; the lint rule prefers
        // the normalized `utf8` spelling but callers may pass either.
        // eslint-disable-next-line unicorn/text-encoding-identifier-case
        encoding === 'utf-8' ||
        encoding === 'unicode-1-1-utf-8'
      ) {
        this.ingest(this.decoder.decode(chunk))
      } else {
        // A non-UTF-8 encoding is transcoded whole per chunk; boundary carry
        // is only implemented for UTF-8, which is the supported streaming
        // encoding for this entry.
        this.ingest(new TextDecoder(encoding).decode(chunk))
      }
    } else {
      throw new TypeError(
        'Expected a string or Uint8Array chunk, got `' + typeof chunk + '`'
      )
    }

    this.chunksWritten += 1
    this.recordHighWater()

    if (this.onStats) {
      this.onStats(this.stats())
    }

    return this
  }

  /**
   * Alias for {@linkcode StreamSession.write}.
   *
   * @param {Chunk} chunk
   * @param {string} [encoding]
   * @returns {this}
   */
  push(chunk, encoding) {
    return this.write(chunk, encoding)
  }

  /**
   * Flush boundary state and assemble the exact document.
   *
   * This does not run the processor; it is used by the terminal methods and
   * by stream adapters.
   *
   * @returns {string}
   *   The complete document.
   */
  finalizeDocument() {
    if (this.finalized) {
      throw new Error('Cannot finalize a `StreamSession` twice')
    }

    const tail = this.decoder.flush()
    if (tail) {
      this.ingest(tail)
    }

    this.commit(this.pendingText)
    this.pendingText = ''
    this.finalized = true

    return this.parts.join('')
  }

  /**
   * Finish the document and process it synchronously.
   *
   * This delegates to `processor.processSync` with the assembled document,
   * so the returned `VFile` and any thrown parse/transform/compile error
   * (including the first error position) are exactly those of the whole-input
   * entry.
   *
   * @param {Chunk} [chunk]
   *   Optional final chunk, written before finishing.
   * @param {string} [encoding]
   * @returns {VFile}
   *   Processed file.
   */
  end(chunk, encoding) {
    if (chunk !== undefined) {
      this.write(chunk, encoding)
    }

    const document = this.finalizeDocument()

    try {
      const result = this.processor.processSync(this.toProcessorInput(document))
      this.status = 'ended'
      return /** @type {VFile} */ (result)
    } catch (error) {
      this.status = 'failed'
      throw error
    }
  }

  /**
   * Finish the document and process it through the asynchronous pipeline.
   *
   * Equivalent to `processor.process(assembledDocument)`; use this when
   * asynchronous transformers are configured.
   *
   * @param {Chunk} [chunk]
   *   Optional final chunk.
   * @param {string} [encoding]
   * @returns {Promise<VFile>}
   *   Processed file.
   */
  async endAsync(chunk, encoding) {
    if (chunk !== undefined) {
      this.write(chunk, encoding)
    }

    const document = this.finalizeDocument()

    try {
      const result = await this.processor.process(
        this.toProcessorInput(document)
      )
      this.status = 'ended'
      return /** @type {VFile} */ (result)
    } catch (error) {
      this.status = 'failed'
      throw error
    }
  }

  /**
   * Feed decoded text into the bounded framing buffer.
   *
   * @param {string} text
   * @returns {undefined}
   */
  ingest(text) {
    if (text === '') return

    this.pendingText += text

    if (this.tagFraming) {
      const lastClosing = this.pendingText.lastIndexOf('>')
      const lastOpening = this.pendingText.lastIndexOf('<')

      if (lastOpening > lastClosing) {
        // A `<` occurs after the last `>`: the tail from it is a tag that
        // may be split in the next chunk. Commit the text before it and keep
        // the half-tag as the uncommitted boundary buffer.
        const halfTag = this.pendingText.slice(lastOpening)
        this.commit(this.pendingText.slice(0, lastOpening))
        this.pendingText = halfTag
      } else {
        // Every tag in the pending tail is closed; all of it is safe to
        // commit.
        this.commit(this.pendingText)
        this.pendingText = ''
      }
    } else {
      this.commit(this.pendingText)
      this.pendingText = ''
    }

    // Hard bound on the observable uncommitted buffer. If a token (for
    // example an unusually long tag without `>`) grows past the bound,
    // force-commit it. The characters remain in the assembled document, so
    // equivalence is unaffected; only the overlap window is truncated.
    if (this.pendingBytes > this.maxPendingBytes) {
      this.commit(this.pendingText)
      this.pendingText = ''
      this.overflowCount += 1
    }
  }

  /**
   * Move text into the assembled document.
   *
   * @param {string} text
   * @returns {undefined}
   */
  commit(text) {
    if (text === '') return
    this.parts.push(text)
    this.committedBytes += utf8ByteLength(text)
  }

  /**
   * Update the high-water mark from the current pending size.
   *
   * @returns {undefined}
   */
  recordHighWater() {
    const pending = this.pendingBytes
    if (pending > this.highWaterMarkBytes) {
      this.highWaterMarkBytes = pending
    }
  }

  /**
   * Build the argument handed to the processor, applying optional file
   * context while keeping the streamed document authoritative.
   *
   * @param {string} document
   * @returns {Compatible}
   */
  toProcessorInput(document) {
    const file = this.fileOption

    if (file === undefined || typeof file === 'string' || isUint8Array(file)) {
      return document
    }

    const vfile = new VFileClass(file)
    vfile.value = document
    return vfile
  }
}

/**
 * Create a bounded streaming session for a processor.
 *
 * @param {StreamProcessorLike} processor
 *   Processor to run the assembled document through.
 * @param {StreamSessionOptions} [options]
 *   Options (optional).
 * @returns {StreamSession}
 *   New session.
 */
export function createStreamSession(processor, options) {
  return new StreamSession(processor, options)
}

/**
 * Consume a synchronous chunk source through a session and finish with
 * `processSync`.
 *
 * @param {StreamProcessorLike} processor
 * @param {ChunkSource} source
 *   Array, iterable, or a single chunk.
 * @param {StreamSessionOptions} [options]
 * @returns {VFile}
 *   Processed file (same as `processor.processSync` of the concatenation).
 */
export function streamProcessSync(processor, source, options) {
  const session = new StreamSession(processor, options)
  consumeSync(source, session)
  return session.end()
}

/**
 * Consume any chunk source (array, sync/async iterable, or Node-style
 * readable stream) through a bounded session and finish asynchronously.
 *
 * @param {StreamProcessorLike} processor
 * @param {ChunkSource} source
 * @param {StreamSessionOptions} [options]
 * @returns {Promise<VFile>}
 *   Processed file.
 */
export async function streamProcess(processor, source, options) {
  const session = new StreamSession(processor, options)
  await consume(source, session)
  return session.endAsync()
}

/**
 * Create a Node-stream-like duplex handle (an event emitter with `write`,
 * `end`, and `pipe`) backed by a bounded session.
 *
 * It mirrors the small surface of `unified-stream` but keeps the bounded
 * boundary buffer: chunks flow through the session and the document is
 * assembled once at `end`.
 *
 * @param {StreamProcessorLike} processor
 * @param {StreamSessionOptions} [options]
 * @returns {StreamHandle}
 *   Duplex-like handle emitting `data`, `end`, `error`, and `warning`.
 */
export function createStream(processor, options) {
  const session = new StreamSession(processor, options)
  const emitter = new MiniEmitter()
  /** @type {boolean} */
  let ended = false

  /** @type {StreamHandle} */
  const handle = {
    readable: true,
    writable: true,
    write: writeHandle,
    end: endHandle,
    pipe: pipeHandle,
    on(event, listener) {
      emitter.on(event, listener)
      return handle
    },
    addListener(event, listener) {
      emitter.addListener(event, listener)
      return handle
    },
    once(event, listener) {
      emitter.once(event, listener)
      return handle
    },
    off(event, listener) {
      emitter.off(event, listener)
      return handle
    },
    removeListener(event, listener) {
      emitter.removeListener(event, listener)
      return handle
    },
    emit(event, ...arguments_) {
      return emitter.emit(event, ...arguments_)
    },
    listenerCount(event) {
      return emitter.listenerCount(event)
    }
  }

  return handle

  /**
   * @param {Chunk | null | undefined} [chunk]
   * @param {string | Function | null | undefined} [encodingOrCallback]
   * @param {Function | null | undefined} [callback]
   * @returns {boolean}
   */
  function writeHandle(chunk, encodingOrCallback, callback) {
    /** @type {string | undefined} */
    let encoding
    if (typeof encodingOrCallback === 'function') {
      callback = encodingOrCallback
    } else if (
      encodingOrCallback !== null &&
      encodingOrCallback !== undefined
    ) {
      encoding = encodingOrCallback
    }

    if (ended) {
      throw new Error('Did not expect `write` after `end`')
    }

    try {
      session.write(chunk ?? undefined, encoding)
    } catch (error) {
      const failure = /** @type {Error} */ (error)
      queueMicrotask(() => {
        emitter.emit('error', failure)
      })
      if (callback) callback(failure)
      return false
    }

    if (callback) callback()
    return true
  }

  /**
   * @param {Chunk | Function | null | undefined} [chunkOrCallback]
   * @param {string | Function | null | undefined} [encodingOrCallback]
   * @param {Function | null | undefined} [callback]
   * @returns {StreamHandle}
   */
  function endHandle(chunkOrCallback, encodingOrCallback, callback) {
    /** @type {Chunk | undefined} */
    let chunk
    /** @type {string | undefined} */
    let encoding

    if (typeof chunkOrCallback === 'function') {
      callback = chunkOrCallback
    } else if (chunkOrCallback !== null && chunkOrCallback !== undefined) {
      chunk = chunkOrCallback
    }

    if (typeof encodingOrCallback === 'function') {
      callback = encodingOrCallback
    } else if (
      encodingOrCallback !== null &&
      encodingOrCallback !== undefined
    ) {
      encoding = encodingOrCallback
    }

    if (ended) {
      return handle
    }

    ended = true

    if (chunk !== undefined) {
      try {
        session.write(chunk, encoding)
      } catch (error) {
        queueMicrotask(() => emitter.emit('error', error))
        if (callback) callback(error)
        return handle
      }
    }

    // `finalizeDocument` cannot fail here: the `ended` guard above guarantees
    // this is the only finalization of the session.
    const document = session.finalizeDocument()

    // `process` with a callback runs the executor directly, so a throw from
    // the parse phase (for example a parser that raises on the first invalid
    // token) propagates synchronously; route it through the error event like
    // every other terminal failure.
    try {
      processor.process(
        session.toProcessorInput(document),
        function (error, file) {
          const messages = file ? file.messages : []
          let index = -1
          while (++index < messages.length) {
            if (messages[index] !== error) {
              emitter.emit('warning', messages[index])
            }
          }

          if (error || !file) {
            queueMicrotask(() => {
              emitter.emit('error', error)
            })
            if (callback) callback(error)
          } else {
            emitter.emit('data', file.value)
            emitter.emit('end')
            if (callback) callback(undefined, file)
          }
        }
      )
    } catch (error) {
      const failure = /** @type {Error} */ (error)
      queueMicrotask(() => {
        emitter.emit('error', failure)
      })
      if (callback) callback(failure)
    }

    return handle
  }

  /**
   * @template D
   * @param {D} destination
   * @param {{end?: boolean | null | undefined} | null | undefined} [options]
   * @returns {D}
   */
  function pipeHandle(destination, options) {
    const destination_ = /** @type {PipeDestination} */ (
      /** @type {unknown} */ (destination)
    )

    /**
     * @param {Value} data
     * @returns {undefined}
     */
    function ondata(data) {
      destination_.write(data)
    }

    /** @returns {undefined} */
    function cleanup() {
      emitter.off('data', ondata)
      emitter.off('end', onended)
      emitter.off('error', onerror)
      emitter.off('close', cleanup)
      if (destination_.removeListener && destination_.on) {
        destination_.removeListener('error', onerror)
        destination_.removeListener('close', cleanup)
      }
    }

    /** @returns {undefined} */
    function onended() {
      if (options?.end !== false && destination_.end) {
        destination_.end()
      }

      cleanup()
    }

    /**
     * @param {Error} _error
     * @returns {undefined}
     */
    function onerror(_error) {
      // Stop forwarding and detach listeners. Errors are delivered through
      // the handle's `error` event to the handle's own listeners.
      cleanup()
    }

    emitter.on('data', ondata)
    emitter.on('end', onended)
    emitter.on('close', cleanup)
    emitter.on('error', onerror)

    if (destination_.on) {
      destination_.on('error', onerror)
      destination_.on('close', cleanup)
    }

    return destination
  }
}

/**
 * Consume a synchronous chunk source into a session.
 *
 * @param {ChunkSource} source
 * @param {StreamSession} session
 * @returns {undefined}
 */
function consumeSync(source, session) {
  if (source === null || source === undefined) return

  if (typeof source === 'string' || isUint8Array(source)) {
    session.write(source)
    return
  }

  if (Array.isArray(source)) {
    for (const chunk of source) session.write(chunk)
    return
  }

  // The explicit iterator type arguments replace the library defaults
  // (`TReturn = any`), which strict type-coverage would otherwise flag.
  const maybeIterable = /** @type {Iterable<Chunk, unknown, unknown>} */ (
    source
  )
  if (typeof maybeIterable[Symbol.iterator] === 'function') {
    for (const chunk of maybeIterable) session.write(chunk)
    return
  }

  throw new TypeError(
    'Expected an array or iterable of chunks, got `' + typeof source + '`'
  )
}

/**
 * Consume any chunk source into a session.
 *
 * @param {ChunkSource} source
 * @param {StreamSession} session
 * @returns {Promise<void>}
 */
async function consume(source, session) {
  if (source === null || source === undefined) return

  if (typeof source === 'string' || isUint8Array(source)) {
    session.write(source)
    return
  }

  if (Array.isArray(source)) {
    for (const chunk of source) session.write(chunk)
    return
  }

  const maybeAsync = /** @type {AsyncIterable<Chunk, unknown, unknown>} */ (
    source
  )
  if (typeof maybeAsync[Symbol.asyncIterator] === 'function') {
    for await (const chunk of maybeAsync) session.write(chunk)
    return
  }

  const maybeIterable = /** @type {Iterable<Chunk, unknown, unknown>} */ (
    source
  )
  if (typeof maybeIterable[Symbol.iterator] === 'function') {
    for (const chunk of maybeIterable) session.write(chunk)
    return
  }

  const maybeStream = /** @type {{on: Function}} */ (source)
  if (typeof maybeStream.on === 'function') {
    await new Promise((resolve, reject) => {
      /** @type {(chunk: Chunk) => void} */
      const onData = (chunk) => {
        session.write(chunk)
      }

      /** @type {() => void} */
      const onEnd = () => resolve(undefined)
      /** @type {(error: Error) => void} */
      const onError = (error) => reject(error)
      maybeStream.on('data', onData)
      maybeStream.on('end', onEnd)
      maybeStream.on('error', onError)
    })
    return
  }

  throw new TypeError(
    'Expected an array, iterable, async iterable, or readable stream of chunks'
  )
}

/**
 * Default bound for the uncommitted boundary buffer: 4 KiB.
 */
const DEFAULT_MAX_PENDING_BYTES = 4096

/**
 * Count the UTF-8 bytes a JavaScript string encodes to.
 *
 * Iterating by code point counts a complete surrogate pair as four bytes;
 * a lone surrogate is counted as three (the length of its U+FFFD encoding).
 *
 * @param {string} value
 * @returns {number}
 */
function utf8ByteLength(value) {
  let length = 0

  for (const character of value) {
    const code = character.codePointAt(0)
    // Iterating a string by code point always yields a non-empty chunk.
    assert(code !== undefined, 'expected a code point')

    if (code < 0x80) {
      length += 1
    } else if (code < 0x8_00) {
      length += 2
    } else if (code <= 0xff_ff) {
      // BMP character, including a lone surrogate.
      length += 3
    } else {
      // Astral code point (for example an emoji from a surrogate pair).
      length += 4
    }
  }

  return length
}

/**
 * Number of UTF-8 bytes in the sequence starting with `lead`.
 *
 * This is a binary codec: bitwise operations are the natural implementation
 * and are confined to the small sequence helpers below.
 *
 * @param {number} lead
 * @returns {number}
 *   Sequence length (1–4), or `0` for an invalid lead byte.
 */
/* eslint-disable no-bitwise */
function sequenceLength(lead) {
  if ((lead & 0xe0) === 0xc0) return 2
  if ((lead & 0xf0) === 0xe0) return 3
  if ((lead & 0xf8) === 0xf0) return 4
  return 0
}

/**
 * Whether `sequence` is a well-formed UTF-8 encoded code point.
 *
 * @param {Array<number>} sequence
 * @returns {boolean}
 */
function isValidSequence(sequence) {
  const needed = sequenceLength(sequence[0])
  // Callers only ever pass a complete sequence starting at a valid lead byte.
  assert(needed > 0 && sequence.length === needed, 'expected a full sequence')

  for (let index = 1; index < needed; index++) {
    if ((sequence[index] & 0xc0) !== 0x80) return false
  }

  const codePoint = decodeCodePoint(sequence)

  return (
    codePoint >= (needed === 2 ? 0x80 : needed === 3 ? 0x8_00 : 0x1_00_00) &&
    codePoint <= 0x10_ff_ff &&
    !(codePoint >= 0xd8_00 && codePoint <= 0xdf_ff)
  )
}

/**
 * Decode a validated UTF-8 sequence to its code point.
 *
 * @param {Array<number>} sequence
 * @returns {number}
 */
function decodeCodePoint(sequence) {
  const lead = sequence[0]

  if (sequence.length === 2) {
    return ((lead & 0x1f) << 6) | (sequence[1] & 0x3f)
  }

  if (sequence.length === 3) {
    return (
      ((lead & 0x0f) << 12) | ((sequence[1] & 0x3f) << 6) | (sequence[2] & 0x3f)
    )
  }

  return (
    ((lead & 0x07) << 18) |
    ((sequence[1] & 0x3f) << 12) |
    ((sequence[2] & 0x3f) << 6) |
    (sequence[3] & 0x3f)
  )
}
/* eslint-enable no-bitwise */

/**
 * @param {unknown} value
 * @returns {value is Uint8Array}
 */
function isUint8Array(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'byteLength' in value &&
    'byteOffset' in value &&
    typeof (/** @type {Uint8Array} */ (value).subarray) === 'function'
  )
}

/**
 * Minimal writable destination accepted by {@linkcode StreamHandle.pipe}.
 *
 * @typedef {Object} PipeDestination
 * @property {(chunk: Value) => unknown} write
 * @property {(() => unknown) | undefined} [end]
 * @property {((event: string, listener: Function) => unknown) | undefined} [on]
 * @property {((event: string, listener: Function) => unknown) | undefined} [removeListener]
 */

/**
 * Callback for {@linkcode StreamHandle.write}.
 *
 * @callback StreamWriteCallback
 * @param {Error | undefined} [error]
 *   Write error, if the chunk could not be accepted.
 * @returns {void}
 *   Nothing.
 */

/**
 * Callback for {@linkcode StreamHandle.end}.
 *
 * @callback StreamEndCallback
 * @param {Error | undefined} [error]
 *   Terminal error, if processing failed.
 * @param {VFile | undefined} [file]
 *   Processed file on success.
 * @returns {void}
 *   Nothing.
 */

/**
 * Listener for {@linkcode StreamHandle} events.
 *
 * @callback StreamHandleListener
 * @param {...unknown} args
 *   Event payloads.
 * @returns {void}
 *   Nothing.
 */

/**
 * Node-stream-like duplex handle returned by {@linkcode createStream}.
 *
 * @typedef {Object} StreamHandle
 * @property {boolean} readable
 * @property {boolean} writable
 * @property {(chunk?: Chunk | null, encodingOrCallback?: string | StreamWriteCallback | null, callback?: StreamWriteCallback | null) => boolean} write
 * @property {(chunkOrCallback?: Chunk | StreamEndCallback | null, encodingOrCallback?: string | StreamEndCallback | null, callback?: StreamEndCallback | null) => StreamHandle} end
 * @property {<D>(destination: D, options?: {end?: boolean | null | undefined} | null | undefined) => D} pipe
 * @property {(event: string, listener: StreamHandleListener) => StreamHandle} on
 * @property {(event: string, listener: StreamHandleListener) => StreamHandle} addListener
 * @property {(event: string, listener: StreamHandleListener) => StreamHandle} once
 * @property {(event: string, listener: StreamHandleListener) => StreamHandle} off
 * @property {(event: string, listener: StreamHandleListener) => StreamHandle} removeListener
 * @property {(event: string, ...args: Array<unknown>) => boolean} emit
 * @property {(event: string) => number} listenerCount
 */

/**
 * @import {CompileResults, Plugin, Processor} from 'unified'
 * @import {Node, Position} from 'unist'
 * @import {VFile} from 'vfile'
 */

/**
 * @typedef {Node & {
 *   children?: Array<TestNode>
 *   position?: Position
 *   value?: string
 * }} TestNode
 *   Node shape used in these tests.
 *
 * @typedef {{
 *   current?: string
 *   events?: Array<string>
 * }} TestData
 *   Data shape used in these tests.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {unified} from 'unified'

test('concurrency', async function (t) {
  await t.test(
    'should give each concurrent `process` call its own context',
    async function () {
      const processor = createProcessor({wait: Promise.resolve()})

      // Baseline: what each input yields on its own.
      const singleAlphaFile = await processor.process('alpha')
      const singleBetaFile = await processor.process('beta')
      const singleAlpha = singleAlphaFile.value
      const singleBeta = singleBetaFile.value

      // Two successful calls at the same time, interleaved on the same
      // data keys, node positions, and plugin local state.
      const gate = createGate()
      const concurrent = createProcessor({wait: gate.promise})
      const pending = Promise.allSettled([
        concurrent.process('alpha'),
        concurrent.process('beta')
      ])

      // Let both calls enter and park inside the transformer.
      await tick()
      await tick()
      gate.release()

      const [alpha, beta] = await pending

      assert.equal(alpha.status, 'fulfilled')
      assert.equal(beta.status, 'fulfilled')
      assert.equal(alpha.value.value, singleAlpha)
      assert.equal(beta.value.value, singleBeta)
      // Each result only contains its own events.
      assert.equal(alpha.value.value, 'alpha@6')
      assert.equal(beta.value.value, 'beta@5')
    }
  )

  await t.test(
    'should keep results stable regardless of completion order',
    async function () {
      const single = createProcessor({wait: Promise.resolve()})
      const singleAlphaFile = await single.process('alpha')
      const singleBetaFile = await single.process('beta')
      const singleAlpha = singleAlphaFile.value
      const singleBeta = singleBetaFile.value

      await Promise.all(
        [
          ['alpha', 'beta'],
          ['beta', 'alpha']
        ].map(async function (order) {
          const gate = createGate()
          const processor = createProcessor({wait: gate.promise})
          const first = processor.process(order[0])
          const second = processor.process(order[1])

          await tick()
          await tick()
          gate.release()

          const [firstResult, secondResult] = await Promise.all([first, second])

          assert.equal(
            firstResult.value,
            order[0] === 'alpha' ? singleAlpha : singleBeta
          )
          assert.equal(
            secondResult.value,
            order[1] === 'alpha' ? singleAlpha : singleBeta
          )
        })
      )
    }
  )

  await t.test(
    'should not let a failed call commit or cancel the other calls',
    async function () {
      const gate = createGate()
      const processor = unified()
        .use(parsePlugin)
        .use(trackingPlugin, {wait: gate.promise})
        .use(failingPlugin)
        .use(compilePlugin)
        .freeze()

      const pending = Promise.allSettled([
        processor.process('alpha'),
        processor.process('gamma'),
        processor.process('beta')
      ])

      await tick()
      await tick()
      gate.release()

      const [alpha, gamma, beta] =
        /** @type {[PromiseFulfilledResult<VFile>, PromiseRejectedResult, PromiseFulfilledResult<VFile>]} */ (
          /** @type {unknown} */ (await pending)
        )

      assert.equal(alpha.status, 'fulfilled')
      assert.equal(beta.status, 'fulfilled')
      assert.equal(gamma.status, 'rejected')
      /** @type {{status: 'rejected'; reason: Error}} */
      const rejectedGamma = /** @type {{status: 'rejected'; reason: Error}} */ (
        /** @type {unknown} */ (gamma)
      )
      assert.match(rejectedGamma.reason.message, /boom:gamma/)
      assert.equal(alpha.value.value, 'alpha@6')
      assert.equal(beta.value.value, 'beta@5')
      assert.ok(!String(alpha.value.value).includes('gamma'))
      assert.ok(!String(beta.value.value).includes('gamma'))
    }
  )

  await t.test(
    'should fully clean up the context when a call is done',
    async function () {
      const gate = createGate()
      const processor = createProcessor({wait: gate.promise})
      const pending = Promise.allSettled([
        processor.process('alpha'),
        processor.process('beta')
      ])

      await tick()
      await tick()
      gate.release()
      await pending

      // Nothing from the calls is left on the shared processor.
      assert.equal(getData(processor, 'current'), undefined)
      assert.equal(getData(processor, 'events'), undefined)

      // And the processor keeps working exactly like a single run.
      const again = await processor.process('alpha')
      assert.equal(again.value, 'alpha@6')
    }
  )

  await t.test(
    'should isolate concurrent `run` calls and clean up afterwards',
    async function () {
      const gate = createGate()
      const processor = createProcessor({wait: gate.promise})
      const tree = function () {
        return /** @type {TestNode} */ ({type: 'root', children: []})
      }

      const pending = Promise.allSettled([
        processor.run(tree(), 'alpha'),
        processor.run(tree(), 'beta')
      ])

      await tick()
      await tick()
      gate.release()

      const [alpha, beta] = await pending

      assert.equal(alpha.status, 'fulfilled')
      assert.equal(beta.status, 'fulfilled')
      assert.deepEqual(/** @type {TestNode} */ (alpha.value).children, [
        {
          type: 'event',
          value: 'alpha',
          position: {
            start: {line: 1, column: 1},
            end: {line: 1, column: 6}
          }
        }
      ])
      assert.deepEqual(/** @type {TestNode} */ (beta.value).children, [
        {
          type: 'event',
          value: 'beta',
          position: {
            start: {line: 1, column: 1},
            end: {line: 1, column: 5}
          }
        }
      ])
      assert.equal(getData(processor, 'current'), undefined)
      assert.equal(getData(processor, 'events'), undefined)
    }
  )

  await t.test(
    'should keep `runSync` and `processSync` working and isolated',
    async function () {
      const processor = unified()
        .use(parsePlugin)
        .use(syncTrackingPlugin)
        .use(compilePlugin)
        .freeze()

      const file = processor.processSync('alpha')
      assert.equal(file.value, 'alpha@6')

      const inputTree = /** @type {TestNode} */ (
        /** @type {unknown} */ ({type: 'root', children: []})
      )
      const tree = /** @type {TestNode} */ (
        processor.runSync(inputTree, 'beta')
      )
      assert.equal(tree.children?.[0].value, 'beta')

      // The sync calls leave no context behind either.
      assert.equal(getData(processor, 'current'), undefined)
      assert.equal(getData(processor, 'events'), undefined)

      // Serial calls still match their single runs.
      assert.equal(processor.processSync('alpha').value, 'alpha@6')
      assert.equal(processor.processSync('beta').value, 'beta@5')
    }
  )

  await t.test(
    'should keep entrypoints on unfrozen processors working as before',
    async function () {
      const processor = unified()
      processor.parser = function (document) {
        return /** @type {TestNode} */ ({
          type: 'root',
          value: document,
          children: []
        })
      }

      processor.compiler = function (tree) {
        return /** @type {TestNode} */ (tree).value || ''
      }

      assert.equal(processor.frozen, undefined)

      // Every entrypoint runs on the processor itself and freezes it.
      const parsed = /** @type {TestNode} */ (processor.parse('delta'))
      assert.equal(parsed.value, 'delta')
      assert.equal(processor.frozen, true)

      const ran = /** @type {TestNode} */ (
        await processor.run(
          /** @type {TestNode} */ ({type: 'root', value: 'echo'})
        )
      )
      assert.equal(ran.value, 'echo')

      const ranSync = /** @type {TestNode} */ (
        processor.runSync(
          /** @type {TestNode} */ ({type: 'root', value: 'foxtrot'})
        )
      )
      assert.equal(ranSync.value, 'foxtrot')

      const stringified = processor.stringify(
        /** @type {TestNode} */ ({type: 'root', value: 'golf', children: []})
      )
      assert.equal(stringified, 'golf')

      const file = await processor.process('hotel')
      assert.equal(file.value, 'hotel')
      assert.equal(processor.processSync('india').value, 'india')
    }
  )
})

/**
 * Read a test-only data key from a processor.
 *
 * The keys used in these tests are not part of {@link Data}.
 *
 * @template {Node | undefined} ParseTree
 * @template {Node | undefined} HeadTree
 * @template {Node | undefined} TailTree
 * @template {Node | undefined} CompileTree
 * @template {CompileResults | undefined} CompileResult
 * @param {Processor<ParseTree, HeadTree, TailTree, CompileTree, CompileResult>} processor
 *   Processor.
 * @param {'current' | 'events'} key
 *   Key.
 * @returns {unknown}
 *   Value.
 */
function getData(processor, key) {
  return /** @type {TestData} */ (processor.data())[key]
}

/**
 * Create a processor where every call can be parked inside the transformer.
 *
 * @param {{wait: Promise<unknown>}} options
 *   Configuration.
 * @returns {Processor<undefined, Node, Node, undefined, undefined>}
 *   Frozen processor.
 */
function createProcessor(options) {
  return unified()
    .use(parsePlugin)
    .use(trackingPlugin, options)
    .use(compilePlugin)
    .freeze()
}

/**
 * Resolve after the current microtask queue has drained.
 *
 * @returns {Promise<undefined>}
 *   Nothing.
 */
function tick() {
  return new Promise(
    /**
     * @param {(value: undefined) => void} resolve
     */
    function (resolve) {
      setImmediate(function () {
        resolve(undefined)
      })
    }
  )
}

/**
 * Create a gate: a promise that stays pending until `release` is called.
 *
 * @returns {{promise: Promise<undefined>, release: () => undefined}}
 *   Gate.
 */
function createGate() {
  /** @type {() => undefined} */
  let release = function () {
    return undefined
  }

  const promise = new Promise(
    /**
     * @param {(value: undefined) => void} resolve
     */
    function (resolve) {
      release = function () {
        resolve(undefined)
        return undefined
      }
    }
  )

  return {promise, release}
}

// `this` in JS is buggy in TS.
/**
 * Parser plugin.
 *
 * @type {Plugin<[], string, Node>}
 */
function parsePlugin() {
  this.parser = function (
    /** @type {string} */ document,
    /** @type {VFile} */ file
  ) {
    return /** @type {TestNode} */ (
      /** @type {unknown} */ ({
        type: 'root',
        value: String(file ?? document),
        children: []
      })
    )
  }
}

// `this` in JS is buggy in TS.
/**
 * Compiler plugin.
 *
 * @type {Plugin<[], Node, string>}
 */
function compilePlugin() {
  this.compiler = function (/** @type {Node} */ tree) {
    const node = /** @type {TestNode} */ (tree)
    return (node.children || [])
      .map(function (child) {
        return (
          String(child.value) +
          '@' +
          /** @type {Position} */ (child.position).end.column
        )
      })
      .join('|')
  }
}

/**
 * Transformer plugin that touches every shared surface: same-name data,
 * node positions, and attacher-local (plugin local) state.
 *
 * @type {Plugin<[{wait: Promise<unknown>}], Node, Node>}
 */
function trackingPlugin(options) {
  const namespace = /** @type {TestData} */ (this.data())
  /** @type {{events: Array<string>}} */
  const local = {events: []}

  return function (tree, file) {
    const node = /** @type {TestNode} */ (tree)
    const id = String(file)
    /** @type {Position} */
    const position = {
      start: {line: 1, column: 1},
      end: {line: 1, column: id.length + 1}
    }

    local.events.push(id)
    namespace.current = id
    namespace.events = local.events.slice()
    node.position = position

    return options.wait.then(function () {
      // When the call resumes, every shared surface must still describe
      // *this* call and only its own events.
      assert.equal(namespace.current, id)
      assert.deepEqual(namespace.events, [id])
      assert.deepEqual(local.events, [id])
      node.children = [{type: 'event', value: id, position}]
    })
  }
}

/**
 * Synchronous variant of {@link trackingPlugin}.
 *
 * @type {Plugin<[], Node, Node>}
 */
function syncTrackingPlugin() {
  const namespace = /** @type {TestData} */ (this.data())
  /** @type {{events: Array<string>}} */
  const local = {events: []}

  return function (tree, file) {
    const node = /** @type {TestNode} */ (tree)
    const id = String(file)
    /** @type {Position} */
    const position = {
      start: {line: 1, column: 1},
      end: {line: 1, column: id.length + 1}
    }

    local.events.push(id)
    namespace.current = id
    namespace.events = local.events.slice()
    node.position = position
    node.children = [{type: 'event', value: id, position}]
  }
}

/**
 * Transformer plugin that fails the `gamma` call.
 *
 * @type {Plugin<[], Node, Node>}
 */
function failingPlugin() {
  return function (_tree, file) {
    if (String(file) === 'gamma') {
      return Promise.reject(new Error('boom:gamma'))
    }
  }
}

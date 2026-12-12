/**
 * @import {Parent} from 'unist'
 */

import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  BadBlockError,
  CanceledError,
  CHECKPOINT_VERSION,
  Checkpoint,
  CorruptedCheckpointError,
  createFileStore,
  createMemoryStore
} from '../lib/checkpoint.js'

/**
 * Treat a plain tree literal as a unist parent for checkpoint construction.
 *
 * @param {unknown} tree
 * @returns {Parent}
 */
function asParent(tree) {
  return /** @type {Parent} */ (tree)
}

test('checkpoint', async function (t) {
  await t.test('should expose stable error names', function () {
    const canceled = new CanceledError('x', /** @type {any} */ ({}))
    const corrupted = new CorruptedCheckpointError('y')
    const badBlock = new BadBlockError('z')

    assert.equal(canceled.name, 'CanceledError')
    assert.equal(corrupted.name, 'CorruptedCheckpointError')
    assert.equal(badBlock.name, 'BadBlockError')
    assert.ok(canceled instanceof Error)
  })

  await t.test('should round-trip through the memory store', async function () {
    const store = createMemoryStore()
    const tree = asParent({
      type: 'root',
      children: [{type: 'word', value: 'a'}]
    })
    const checkpoint = Checkpoint.create('doc', 'a', tree)

    await checkpoint.save(store)

    const loaded = await Checkpoint.load(store, 'doc')
    assert.ok(loaded)
    assert.deepEqual(loaded.data, checkpoint.data)
    assert.equal(loaded.data.state, 'parsed')
    assert.equal(loaded.data.blockIndex, 0)
    assert.equal(loaded.data.version, CHECKPOINT_VERSION)

    await loaded.remove(store)
    assert.equal(await Checkpoint.load(store, 'doc'), undefined)
  })

  await t.test(
    'should return `undefined` for an unknown id',
    async function () {
      const store = createMemoryStore()
      assert.equal(await Checkpoint.load(store, 'nope'), undefined)
    }
  )

  await t.test(
    'should persist JSON readable by a fresh store handle',
    async function () {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-cp-'))

      try {
        const first = createFileStore(directory)
        const checkpoint = Checkpoint.create(
          'doc',
          'a b',
          asParent({
            type: 'root',
            children: [{type: 'word', value: 'a'}]
          })
        )
        checkpoint.data.state = 'running'
        checkpoint.data.blockIndex = 1
        await checkpoint.save(first)

        // A second handle stands in for a brand-new process.
        const second = createFileStore(directory)
        const loaded = await Checkpoint.load(second, 'doc')

        assert.ok(loaded)
        assert.equal(loaded.data.state, 'running')
        assert.equal(loaded.data.blockIndex, 1)
        assert.deepEqual(loaded.data.tree, checkpoint.data.tree)

        // The on-disk record is plain JSON.
        const raw = await readFile(
          path.join(directory, 'doc.checkpoint.json'),
          'utf8'
        )
        assert.doesNotThrow(function () {
          JSON.parse(raw)
        })
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )

  await t.test('should leave no file after removal', async function () {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-cp-'))

    try {
      const store = createFileStore(directory)
      const checkpoint = Checkpoint.create(
        'doc',
        'a',
        asParent({type: 'root', children: []})
      )
      await checkpoint.save(store)
      await checkpoint.remove(store)

      assert.equal(await Checkpoint.load(store, 'doc'), undefined)
      // Removing again is a no-op, not an error.
      await assert.doesNotReject(function () {
        return checkpoint.remove(store)
      })
    } finally {
      await rm(directory, {recursive: true, force: true})
    }
  })

  await t.test(
    'should reject invalid JSON with a stable error',
    async function () {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-cp-'))

      try {
        const store = createFileStore(directory)
        const {writeFile} = await import('node:fs/promises')
        await writeFile(
          path.join(directory, 'broken.checkpoint.json'),
          '{not json'
        )

        await assert.rejects(
          function () {
            return Checkpoint.load(store, 'broken')
          },
          function (error) {
            return (
              error instanceof CorruptedCheckpointError &&
              /invalid JSON/.test(error.message)
            )
          }
        )
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )

  await t.test(
    'should reject records with an unknown version',
    async function () {
      const store = createMemoryStore()
      await store.save('old', JSON.stringify({version: 0}))

      await assert.rejects(function () {
        return Checkpoint.load(store, 'old')
      }, CorruptedCheckpointError)
    }
  )

  await t.test(
    'should reject records with a bad state or block index',
    async function () {
      const store = createMemoryStore()
      const base = {
        version: CHECKPOINT_VERSION,
        documentId: 'doc',
        document: 'a',
        tree: {type: 'root', children: []}
      }

      await store.save(
        'bad-state',
        JSON.stringify({...base, state: 'nope', blockIndex: 0})
      )
      await store.save(
        'bad-index',
        JSON.stringify({...base, state: 'parsed', blockIndex: -1})
      )

      await assert.rejects(function () {
        return Checkpoint.load(store, 'bad-state')
      }, /invalid state/)
      await assert.rejects(function () {
        return Checkpoint.load(store, 'bad-index')
      }, /invalid `blockIndex`/)
    }
  )

  await t.test('should track failed and complete flags', function () {
    const failed = Checkpoint.create(
      'a',
      'a',
      asParent({type: 'root', children: []})
    )
    failed.data.state = 'failed'
    failed.data.failureReason = 'truncated block'

    const done = Checkpoint.create(
      'b',
      'b',
      asParent({type: 'root', children: []})
    )
    done.data.state = 'complete'

    assert.equal(failed.failed, true)
    assert.equal(failed.complete, false)
    assert.equal(done.complete, true)
    assert.equal(done.failed, false)
  })

  await t.test(
    'should reject non-object and structurally invalid records',
    async function () {
      const store = createMemoryStore()
      const base = {
        version: CHECKPOINT_VERSION,
        documentId: 'doc',
        document: 'a',
        state: 'parsed',
        tree: {type: 'root', children: []},
        blockIndex: 0
      }

      await store.save('array', JSON.stringify([]))
      await store.save('primitive', JSON.stringify(42))
      await store.save(
        'no-id',
        JSON.stringify({...base, documentId: undefined})
      )
      await store.save(
        'no-document',
        JSON.stringify({...base, document: undefined})
      )
      await store.save('no-tree', JSON.stringify({...base, tree: undefined}))
      await store.save(
        'bad-reason',
        JSON.stringify({...base, state: 'failed', failureReason: 7})
      )

      /** @type {Array<[string, RegExp]>} */
      const cases = [
        ['array', /expected an object/],
        ['primitive', /expected an object/],
        ['no-id', /missing `documentId`/],
        ['no-document', /missing `document`/],
        ['no-tree', /missing `tree`/],
        ['bad-reason', /invalid `failureReason`/]
      ]

      for (const [id, message] of cases) {
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(function () {
          return Checkpoint.load(store, id)
        }, message)
      }
    }
  )

  await t.test(
    'should propagate non-ENOENT file store errors',
    async function () {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-cp-'))

      try {
        // Reading through a path that is actually a directory surfaces a
        // non-ENOENT error, which must be rethrown rather than swallowed.
        const store = createFileStore(directory)
        await store.save('doc', '{}')
        const {mkdir} = await import('node:fs/promises')
        // Replace the checkpoint file with a directory of the same name.
        const {rm} = await import('node:fs/promises')
        await rm(path.join(directory, 'doc.checkpoint.json'))
        await mkdir(path.join(directory, 'doc.checkpoint.json'))

        await assert.rejects(function () {
          return Checkpoint.load(store, 'doc')
        })
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )

  await t.test(
    'should rethrow non-ENOENT errors when removing',
    async function () {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'unified-cp-'))

      try {
        const store = createFileStore(directory)
        const checkpoint = Checkpoint.create(
          'doc',
          'a',
          asParent({type: 'root', children: []})
        )
        await checkpoint.save(store)

        // Make the target a directory so `rm` (without recursive) fails with a
        // non-ENOENT error.
        const {rm, mkdir} = await import('node:fs/promises')
        await rm(path.join(directory, 'doc.checkpoint.json'))
        await mkdir(path.join(directory, 'doc.checkpoint.json'))

        await assert.rejects(function () {
          return checkpoint.remove(store)
        })
      } finally {
        await rm(directory, {recursive: true, force: true})
      }
    }
  )
})

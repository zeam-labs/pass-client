import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { hashMessage, hashTypedData } from 'viem'

// LMS, the hash-based signature of RFC 8554, with the one LM-OTS parameter set an LmsAccount
// takes (LMOTS_SHA256_N32_W4). An LMS key signs with SHA-256 alone: no elliptic curve.
//
// LMS is STATEFUL. Each leaf signs one message, ever. A leaf that signs two messages lets anyone
// forge a third, and for an account that can be a transfer of everything in it. So the leaf
// counter is written to disk, and flushed, BEFORE a signature is made (LmsState.take), and a
// state directory must never be copied, restored from a backup, or shared by two machines.

const N = 32
const W = 4
const P = 67
const LS = 4
const TOP = 15
export const OTS_TYPE = 3
export const RESERVED = 8
const HEIGHTS = { 5: 5, 6: 10, 7: 15, 8: 20, 9: 25 }
const D_PBLC = Buffer.from([0x80, 0x80])
const D_MESG = Buffer.from([0x81, 0x81])
const D_LEAF = Buffer.from([0x82, 0x82])
const D_INTR = Buffer.from([0x83, 0x83])

const H = (...parts) => {
  const h = createHash('sha256')
  for (const p of parts) h.update(p)
  return h.digest()
}
const u32 = (n) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}
const u16 = (n) => Buffer.from([(n >> 8) & 0xff, n & 0xff])
const bytes = (v, length, name) => {
  const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v).replace(/^0x/i, ''), 'hex')
  if (b.length !== length) throw new Error(`${name} must be ${length} bytes`)
  return b
}

export function heightOf(lmsType) {
  const h = HEIGHTS[lmsType]
  if (h === undefined) throw new Error(`no LMS typecode ${lmsType}: 5 (height 5) to 9 (height 25)`)
  return h
}

// The 67 digits of Q || Cksm(Q): 64 nibbles of Q, then the 3 nibbles of the checksum (RFC 8554
// Algorithm 2: the sum of 15 - digit, shifted left by 4, read from its top).
function digits(q32) {
  const a = new Array(P)
  let sum = 0
  for (let i = 0; i < 64; i++) {
    a[i] = (q32[i >> 1] >> (i & 1 ? 0 : 4)) & 0xf
    sum += TOP - a[i]
  }
  const ck = (sum << LS) & 0xffff
  a[64] = (ck >> 12) & 0xf
  a[65] = (ck >> 8) & 0xf
  a[66] = (ck >> 4) & 0xf
  return a
}

function chain(id, q4, i, from, to, start) {
  let tmp = start
  const head = Buffer.concat([id, q4, u16(i)])
  for (let j = from; j < to; j++) tmp = H(head, Buffer.from([j]), tmp)
  return tmp
}

// RFC 8554 Appendix A: x_q[i] = H(I || u32(q) || u16(i) || 0xff || SEED)
const secret = (id, q4, i, seed) => H(id, q4, u16(i), Buffer.from([0xff]), seed)

function otsPublic(id, seed, q) {
  const q4 = u32(q)
  const z = []
  for (let i = 0; i < P; i++) z.push(chain(id, q4, i, 0, TOP, secret(id, q4, i, seed)))
  return H(id, q4, D_PBLC, ...z)
}

/** The whole tree of a key, node r at byte 32 * r (node 1 is the root). Slow for tall trees: about 1,000 hashes a leaf. */
export function buildTree({ id, seed, lmsType }, onProgress = null) {
  id = bytes(id, 16, 'id')
  seed = bytes(seed, N, 'seed')
  const h = heightOf(lmsType)
  const leaves = 2 ** h
  const tree = Buffer.alloc(2 * leaves * N)
  for (let q = 0; q < leaves; q++) {
    H(id, u32(leaves + q), D_LEAF, otsPublic(id, seed, q)).copy(tree, (leaves + q) * N)
    if (onProgress !== null && (q & 0x3ff) === 0x3ff) onProgress(q + 1, leaves)
  }
  for (let r = leaves - 1; r >= 1; r--) H(id, u32(r), D_INTR, tree.subarray(2 * r * N, (2 * r + 2) * N)).copy(tree, r * N)
  return tree
}

export const rootOf = (tree) => Buffer.from(tree.subarray(N, 2 * N))

/** One LMS signature (RFC 8554 section 5.4): u32(q) || u32(otsType) || C || y[0..66] || u32(lmsType) || path. */
export function sign({ id, seed, lmsType, tree }, q, message) {
  id = bytes(id, 16, 'id')
  seed = bytes(seed, N, 'seed')
  const h = heightOf(lmsType)
  if (!Number.isInteger(q) || q < 0 || q >= 2 ** h) throw new Error(`leaf ${q} is outside a tree of height ${h}`)
  if (!Buffer.isBuffer(tree) || tree.length !== 2 * 2 ** h * N) throw new Error('the tree does not match the key')
  const q4 = u32(q)
  // C is derived, not drawn: the same leaf and message always give the same signature, so a
  // retry of one signing is not a second signature.
  const c = H(Buffer.from('zeam-pass/lms-c'), seed, id, q4, message)
  const a = digits(H(id, q4, D_MESG, c, message))
  const parts = [q4, u32(OTS_TYPE), c]
  for (let i = 0; i < P; i++) parts.push(chain(id, q4, i, 0, a[i], secret(id, q4, i, seed)))
  parts.push(u32(lmsType))
  for (let node = 2 ** h + q; node > 1; node = Math.floor(node / 2)) parts.push(tree.subarray((node ^ 1) * N, ((node ^ 1) + 1) * N))
  return Buffer.concat(parts)
}

/** RFC 8554 Algorithm 6a. True when `signature` is this public key's signature of `message`. */
export function verify({ id, root, lmsType }, message, signature) {
  try {
    id = bytes(id, 16, 'id')
    root = bytes(root, N, 'root')
    const h = heightOf(lmsType)
    const sig = Buffer.isBuffer(signature) ? signature : Buffer.from(String(signature).replace(/^0x/i, ''), 'hex')
    const pathAt = 12 + N * (P + 1)
    if (sig.length !== pathAt + N * h) return false
    const q = sig.readUInt32BE(0)
    if (sig.readUInt32BE(4) !== OTS_TYPE || sig.readUInt32BE(pathAt - 4) !== lmsType || q >= 2 ** h) return false
    const q4 = u32(q)
    const a = digits(H(id, q4, D_MESG, sig.subarray(8, 40), message))
    const z = []
    for (let i = 0; i < P; i++) z.push(chain(id, q4, i, a[i], TOP, sig.subarray(40 + N * i, 72 + N * i)))
    let node = 2 ** h + q
    let tmp = H(id, u32(node), D_LEAF, H(id, q4, D_PBLC, ...z))
    for (let i = 0; i < h; i++) {
      const sibling = sig.subarray(pathAt + N * i, pathAt + N * (i + 1))
      tmp = node & 1 ? H(id, u32(Math.floor(node / 2)), D_INTR, sibling, tmp) : H(id, u32(Math.floor(node / 2)), D_INTR, tmp, sibling)
      node = Math.floor(node / 2)
    }
    return tmp.equals(root)
  } catch {
    return false
  }
}

function durable(path, text) {
  const tmp = `${path}.${process.pid}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
  const dir = openSync(join(path, '..'), 'r')
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

/**
 * The state of one LMS key on disk: its tree (computed once) and its leaf counter.
 * `take()` is the only way to get a leaf, and it has advanced and flushed the counter before it
 * returns. A crash after `take()` wastes a leaf; it never reuses one.
 * A key's state is made once, with `create: true`, in a directory that holds none. Without it
 * the tree and the counter must both be there: a missing counter is never read as leaf 0.
 */
export class LmsState {
  constructor(dir, key, { onProgress = null, create = false } = {}) {
    this.dir = dir
    this.id = bytes(key.id, 16, 'id')
    this.seed = bytes(key.seed, N, 'seed')
    this.lmsType = key.lmsType
    this.height = heightOf(key.lmsType)
    this.leaves = 2 ** this.height
    const treeFile = join(dir, 'tree.bin')
    this.counter = join(dir, 'leaf')
    const expected = 2 * this.leaves * N
    let tree
    if (create) {
      if (existsSync(treeFile) || existsSync(this.counter)) throw new Error(`${dir} already holds an LMS key's state: a new key is made in a directory of its own`)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      tree = buildTree({ id: this.id, seed: this.seed, lmsType: this.lmsType }, onProgress)
      const tmp = `${treeFile}.${process.pid}.tmp`
      const out = openSync(tmp, 'wx', 0o600)
      try {
        writeSync(out, tree)
        fsyncSync(out)
      } finally {
        closeSync(out)
      }
      renameSync(tmp, treeFile)
      durable(this.counter, '0\n')
    } else {
      if (!existsSync(treeFile) || !existsSync(this.counter)) throw new Error(`${dir} does not hold this key's tree and leaf counter. A key signs only from the directory --lms-new made for it, which records every leaf it has used: move that directory here. Nothing starts a key again from leaf 0, because a leaf that signs twice breaks the key.`)
      tree = readFileSync(treeFile)
      if (tree.length !== expected) throw new Error(`${treeFile} is not a tree of height ${this.height}: the height set for this key is not the height it was made with`)
    }
    if (!H(this.id, u32(this.leaves), D_LEAF, otsPublic(this.id, this.seed, 0)).equals(tree.subarray(this.leaves * N, (this.leaves + 1) * N))) {
      throw new Error(`${treeFile} was built for another key`)
    }
    this.tree = tree
    this.root = rootOf(tree)
  }

  get publicKey() {
    return { id: `0x${this.id.toString('hex')}`, root: `0x${this.root.toString('hex')}`, lmsType: this.lmsType }
  }

  /** The next unused leaf, as the counter file has it. */
  peek() {
    const text = readFileSync(this.counter, 'utf8').trim()
    if (!/^\d+$/.test(text)) throw new Error(`${this.counter} does not hold a leaf number. Do not guess one: a reused leaf breaks the key.`)
    return Number(text)
  }

  /** How many leaves may still sign an ERC-1271 message (the last RESERVED sign `execute` only). */
  left() {
    return Math.max(0, this.leaves - RESERVED - this.peek())
  }

  /**
   * Take the next leaf. `reserved: true` may use the last RESERVED leaves (for `execute`, the way
   * out); otherwise they are refused, as the account refuses them.
   */
  take({ reserved = false } = {}) {
    const lock = `${this.counter}.lock`
    let fd
    try {
      fd = openSync(lock, 'wx', 0o600)
    } catch (e) {
      if (e?.code === 'EEXIST') throw new Error(`${lock} exists: another process is signing with this key, or one died while signing. If none is running, remove the lock; never edit ${this.counter}.`)
      throw e
    }
    try {
      const q = this.peek()
      const limit = reserved ? this.leaves : this.leaves - RESERVED
      if (q >= limit) throw new Error(reserved ? `this key has signed all ${this.leaves} times it can` : `this key has ${this.leaves - q} leaves left, kept for leaving (execute): move to a new account`)
      durable(this.counter, `${q + 1}\n`)
      if (this.peek() !== q + 1) throw new Error(`${this.counter} did not take the new leaf number; nothing was signed`)
      return q
    } finally {
      closeSync(fd)
      rmSync(lock, { force: true })
    }
  }

  sign(message, options = {}) {
    const q = this.take(options)
    return sign({ id: this.id, seed: this.seed, lmsType: this.lmsType, tree: this.tree }, q, message)
  }
}

const TAG = Buffer.from('ZEAM LmsAccount v1')
const word = (n) => Buffer.from(BigInt(n).toString(16).padStart(64, '0'), 'hex')
const hex = (b) => `0x${b.toString('hex')}`

/** The bytes an LmsAccount's key signs to vouch for `hash` (LmsAccount.signedMessage). */
export const signedMessage = (chainId, account, hash) => Buffer.concat([TAG, word(chainId), bytes(account, 20, 'account'), Buffer.from([0]), bytes(hash, 32, 'hash')])

/** The bytes an LmsAccount's key signs to make one call (LmsAccount.executeMessage). `dataHash` is keccak256(data). */
export const executeMessage = (chainId, account, nonce, deadline, to, value, dataHash) =>
  Buffer.concat([TAG, word(chainId), bytes(account, 20, 'account'), Buffer.from([1]), word(nonce), word(deadline), bytes(to, 20, 'to'), word(value), bytes(dataHash, 32, 'dataHash')])

/**
 * A signer for an LmsAccount, shaped like a viem account where this client uses one: `address`,
 * `signTypedData`, `signMessage`. Every signature spends a leaf.
 */
export function lmsAccount({ address, chainId, state }) {
  const over = (hash) => hex(state.sign(signedMessage(chainId, address, hash)))
  return {
    address,
    type: 'local',
    source: 'lms',
    lms: state,
    async signTypedData(typed) {
      return over(hashTypedData(typed))
    },
    async signMessage({ message }) {
      return over(hashMessage(message))
    },
    async signExecute({ nonce, deadline, to, value = 0n, dataHash }) {
      return hex(state.sign(executeMessage(chainId, address, nonce, deadline, to, value, dataHash), { reserved: true }))
    },
  }
}

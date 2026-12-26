import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { getAddress, isAddress } from 'viem'
import { LmsState, RESERVED, lmsAccount } from './lms.mjs'
import { lmsSetting, TAG } from './env.mjs'

// An LMS payer (experimental): a contract account on Base whose only signer is an LMS hash-based key.
// This file reads its settings, opens its key's state, and says no, in one sentence each, to what
// a contract account cannot do. A key's state (its tree and its leaf counter) lives in one place,
// named for the key and for nothing else: not the seller, not the account address, not the chain.
// One key then has one counter however many sellers it pays and wherever its account is deployed.

export const HEIGHT_TYPES = { 5: 5, 10: 6, 15: 7, 20: 8 }
export const PAYER_HEIGHT = 10
export const VOUCHER_HEIGHT = 15

export const SELF_SEND = 'an LMS account is a contract and cannot send a transaction, so nothing is sent from it: the relay path is the one to use (--refund and --refund --exit, with no --self-send).'
export const X402_BATCH = 'an LMS account pays by MPP (a session or a charge) and under the x402 exact scheme; it cannot pay x402 batch-settlement, whose client recovers a voucher\'s ECDSA signer when it resyncs a channel and an LMS signature has none. Nothing was signed.'

const hexProblem = (v, digits, what) => {
  if (new RegExp(`^0x[0-9a-fA-F]{${digits}}$`).test(v)) return null
  if (/\.\.\.|…|[<>]/.test(v)) return 'it is the placeholder from an example'
  if (new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(v)) return 'it has no 0x in front'
  const hex = /^0x([0-9a-fA-F]*)$/.exec(v)
  if (hex) return `it has ${hex[1].length} hex digits after 0x, and ${what} has ${digits}`
  return `it is not 0x followed by ${digits} hex digits`
}

const addressProblem = (v) => {
  if (isAddress(v, { strict: false })) return null
  return hexProblem(v, 40, 'an address') ?? 'it is not an address'
}

function keyAt(prefix, env, defaultHeight) {
  const get = (n) => lmsSetting(`${prefix}${n}`, env)
  const N = (n) => `PASS_${prefix}${n}`
  const account = get('ACCOUNT')
  const parts = [['LMS_SEED', get('LMS_SEED')], ['LMS_ID', get('LMS_ID')], ['LMS_HEIGHT', get('LMS_HEIGHT')]]
  if (account === undefined) {
    const stray = parts.filter(([, v]) => v !== undefined)
    if (stray.length) throw new Error(`${stray.map(([n]) => N(n)).join(' and ')} ${stray.length > 1 ? 'are' : 'is'} set and ${N('ACCOUNT')} is not: ${N('ACCOUNT')} is the address of the LmsAccount these belong to.`)
    return null
  }
  const missing = parts.slice(0, 2).filter(([, v]) => v === undefined).map(([n]) => N(n))
  if (missing.length) throw new Error(`${N('ACCOUNT')} is set and ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not: the account is paid from with the LMS key's seed (0x and 64 hex digits) and identifier (0x and 32 hex digits), which \`--lms-new\` prints.`)
  const bad = (name, why) => new Error(`${N(name)} is set and is not valid: ${why}.`)
  const wrongAccount = addressProblem(account)
  if (wrongAccount) throw bad('ACCOUNT', `${wrongAccount}. It is the account's address, 0x and 40 hex digits`)
  const seed = parts[0][1]
  const id = parts[1][1]
  const seedWrong = hexProblem(seed, 64, 'a seed')
  if (seedWrong) throw bad('LMS_SEED', `${seedWrong}. It is 0x followed by 64 hex digits`)
  const idWrong = hexProblem(id, 32, 'an identifier')
  if (idWrong) throw bad('LMS_ID', `${idWrong}. It is 0x followed by 32 hex digits`)
  const raw = parts[2][1]
  const height = raw === undefined ? defaultHeight : /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!(height in HEIGHT_TYPES)) throw bad('LMS_HEIGHT', `it is ${raw}, and a height is 5, 10, 15 or 20`)
  return { address: getAddress(account), seed: seed.toLowerCase(), id: id.toLowerCase(), height, lmsType: HEIGHT_TYPES[height] }
}

/**
 * The LMS payer the environment names: null when it names none, `{ payer, voucher }` when it does,
 * and an Error saying what is wrong when what it names cannot be used.
 */
export function lmsPlan(env = process.env, { key = null, keyName = 'PASS_PRIVATE_KEY', cardPayer = null } = {}) {
  const payer = keyAt('', env, PAYER_HEIGHT)
  const voucher = keyAt('VOUCHER_', env, VOUCHER_HEIGHT)
  if (payer === null && voucher === null) return null
  if (payer === null) throw new Error('PASS_VOUCHER_ACCOUNT is set and PASS_ACCOUNT is not: the voucher account signs for the payer account, which pays.')
  if (key) throw new Error(`PASS_ACCOUNT and ${keyName} are both set: one account pays. Unset one of them.`)
  if (cardPayer) throw new Error('PASS_ACCOUNT and PASS_PAYER_ADDRESS are both set: PASS_PAYER_ADDRESS spends another wallet\'s x402 channel with a spending key, which an LMS account does not do. Unset one of them.')
  if (voucher && voucher.address === payer.address) throw new Error('PASS_VOUCHER_ACCOUNT is the same address as PASS_ACCOUNT: the voucher account is a second account, so that a voucher never spends a leaf of the one that holds the money.')
  if (voucher && (voucher.id === payer.id || voucher.seed === payer.seed)) throw new Error('PASS_VOUCHER_LMS_SEED or PASS_VOUCHER_LMS_ID is the same as the payer account\'s: the voucher account has an LMS key of its own, made by its own --lms-new. One key behind two accounts would sign two messages with one leaf.')
  return { payer, voucher }
}

/** Where LMS keys keep their state: PASS_LMS_STATE_DIR, or `~/.x402-mcp-bridge/lms`. Never under a seller's or an account's directory. */
export const lmsDirOf = (env = process.env) => resolve(lmsSetting('LMS_STATE_DIR', env) ?? join(homedir(), '.x402-mcp-bridge', 'lms'))
export const stateDirOf = (lmsDir, id) => join(lmsDir, String(id).toLowerCase().replace(/^0x/, ''))

/** The signer of one LMS key, its state under `<lmsDir>/<key id>/`, where `--lms-new` made it. It is opened, never made, here. */
export function openAccount(cfg, { lmsDir, chainId, log = (m) => console.error(TAG, m) }) {
  const dir = stateDirOf(lmsDir, cfg.id)
  const state = new LmsState(dir, { id: cfg.id, seed: cfg.seed, lmsType: cfg.lmsType })
  log(`LMS key of ${cfg.address}: root ${state.publicKey.root}, ${state.left()} leaves left for signing`)
  return lmsAccount({ address: cfg.address, chainId, state })
}

const warned = new WeakSet()

/**
 * Why this account may not sign for a paid call, or null. A key that is not an LMS key is never
 * refused here. Fewer than a tenth of the ordinary leaves left is said once, to `log`.
 */
export function leafProblem(account, { log = (m) => console.error(TAG, m), need = 1 } = {}) {
  const state = account?.lms
  if (!state) return null
  const left = state.left()
  if (left < need) {
    return `the LMS key of ${account.address} is out of ordinary leaves: ${left} left, and this needs ${need}. The last ${RESERVED} of its leaves sign nothing but \`execute\`, the call that moves what the account holds, and --refund and --refund --exit sign with ordinary leaves too: move the funds out with --lms-withdraw and use a new account. Nothing was signed.`
  }
  const ordinary = state.leaves - RESERVED
  if (left * 10 < ordinary && !warned.has(account)) {
    warned.add(account)
    log(`WARNING: the LMS key of ${account.address} has ${left} of its ${ordinary} ordinary leaves left. Every signature spends one, and a spent leaf is never signed with again. Move to a new account before it runs out.`)
  }
  return null
}

const WARNINGS = [
  'The LmsAccount contract is not deployed on Base and is not audited. Do not fund one: nothing here deploys it or funds it.',
  'The state directory of a key (the tree and the leaf counter, in the directory named below) must never be copied, restored from a backup, or shared by two machines: a leaf that signs twice lets anyone forge a signature, and for an account that can be a transfer of everything in it.',
  'A software signer does not meet the hardware condition of NIST SP 800-208. This is experimental.',
]

/** `--lms-new`: a fresh seed and identifier, the tree built, and what to deploy and what to keep. Deploys and funds nothing. */
export function lmsNew({ height = PAYER_HEIGHT, lmsDir = lmsDirOf(), log = (m) => console.error(TAG, m), random = randomBytes } = {}) {
  if (!(height in HEIGHT_TYPES)) throw new Error(`a height is 5, 10, 15 or 20; ${height} is not`)
  const lmsType = HEIGHT_TYPES[height]
  const id = `0x${random(16).toString('hex')}`
  const seed = `0x${random(32).toString('hex')}`
  log(`building a new LMS key of height ${height} (${2 ** height} leaves). This takes seconds to minutes`)
  let last = Date.now()
  const dir = stateDirOf(lmsDir, id)
  const state = new LmsState(dir, { id, seed, lmsType }, { create: true, onProgress: (done, of) => { if (Date.now() - last >= 5000) { last = Date.now(); log(`${done} of ${of} leaves`) } } })
  const root = state.publicKey.root
  return [
    `LMS public key (height ${height}, ${2 ** height} leaves; the last ${RESERVED} sign \`execute\` only)`,
    `  id:      ${id}`,
    `  root:    ${root}`,
    `  lmsType: ${lmsType}`,
    '',
    'The three arguments of the LmsAccount constructor, LmsAccount(bytes16 id, bytes32 root, uint32 lmsType):',
    `  ${id}`,
    `  ${root}`,
    `  ${lmsType}`,
    '',
    'Keep these lines. The seed is the private key of the account; it is read from the environment, signs here, and is never sent anywhere. It is shown once:',
    `  PASS_LMS_SEED=${seed}`,
    `  PASS_LMS_ID=${id}`,
    `  PASS_LMS_HEIGHT=${height}`,
    'and, once the account is deployed: PASS_ACCOUNT=<its address>',
    'For a voucher account, the same four lines are named PASS_VOUCHER_LMS_SEED, PASS_VOUCHER_LMS_ID, PASS_VOUCHER_LMS_HEIGHT and PASS_VOUCHER_ACCOUNT.',
    '',
    'The key\'s tree and its leaf counter were written to:',
    `  ${dir}`,
    'The key signs only from that directory. To use the key on another machine, move the directory there, and never copy it: two copies are two counters. The seed alone does not sign.',
    '',
    ...WARNINGS.map((w) => `Warning: ${w}`),
    '',
  ].join('\n')
}

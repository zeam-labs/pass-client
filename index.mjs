#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { wrapMCPClientWithPayment } from '@x402/mcp'
import { paymentsFor, selectorFor, paymentRefused, paymentNotTaken, floorStrategy, learnFloor, untilAnswered, readsPaymentOnly, unhurried, PREFERRED } from './client.mjs'
import { withAgent } from './agent.mjs'
import { toClientEvmSigner } from '@x402/evm'
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage'
import { computeChannelId, buildChannelConfig } from '@x402/evm/batch-settlement/client'
import { privateKeyToAccount } from 'viem/accounts'
import { createPublicClient, createWalletClient, http, fallback, keccak256, toHex, getAddress, isAddress, encodeFunctionData, parseAbi } from 'viem'
import { passRefund, rebaseChannel, sendSignedRefund, refundUrlBeside, refundUrlInTerms, readSeller, rememberRefundUrl, rememberPayingChannel, channelsElsewhere, sellerOf, hearingMcp, withGrant, channelOnChain, voucherSigner, lmsVoucherOwned, withdrawable } from './refund.mjs'
import { LINE_META, PRICE_META, LINE_GONE, lineUrlOf, lineUrlBeside, timeOf, timeFromTerms, isTimeTag, bodyOf, codeOf, meterOf, timeTerms, buyFor, askedMicro, MIN_BUY_MS, openLine, lineOp, marginFor, slowestFor, keepAhead } from './line.mjs'
import { FETCH_TOOL, isFetchTool, makeFetchTool } from './fetch.mjs'
import { makeSessions, sessionTrust, splitHint, httpTransport, mcpTransport, SESSION_MODES } from './session.mjs'
import { setting, nameInForce, lmsSetting, verifyReader, TAG } from './env.mjs'
import { lmsPlan, lmsNew, lmsDirOf, openAccount, HEIGHT_TYPES, PAYER_HEIGHT, SELF_SEND } from './lmspay.mjs'
import * as chains from 'viem/chains'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'

const UPSTREAM =
  setting('MCP_URL') ?? setting('UPSTREAM') ?? 'https://mcp.zeamprism.com/mcp'
const KEY = setting('PRIVATE_KEY') ?? process.env.PRISM_PRIVATE_KEY
const KEY_NAME = setting('PRIVATE_KEY') === undefined && process.env.PRISM_PRIVATE_KEY !== undefined ? 'PRISM_PRIVATE_KEY' : nameInForce('PRIVATE_KEY')
const NETWORK = setting('NETWORK') ?? 'eip155:8453'
const WANT = (setting('ASSET') ?? '').toLowerCase()
const NAME = setting('NAME') ?? 'zeam-pass'
const GRANT = setting('GRANT') || null
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const log = (...a) => console.error(TAG, ...a)

const argv = process.argv.slice(2)
const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? null : (argv[i + 1] ?? '') }
const has = (name) => argv.includes(name)

if (has('--version') || has('-v')) {
  process.stdout.write(`${VERSION}\n`)
  process.exit(0)
}

if (has('--help') || has('-h')) {
  process.stdout.write([
    `zeam-pass ${VERSION} — the ZEAM :: Pass client: pay for MCP tools and paid URLs with a wallet.`,
    '',
    '  With your key exported as PASS_PRIVATE_KEY:',
    '',
    '    npx -y @zeampass/client --call call_rpc \'{"chain":"base","method":"eth_blockNumber","params":[]}\'',
    '    npx -y @zeampass/client --tools',
    '    npx -y @zeampass/client --call paid_fetch \'{"url":"https://…","pay":false}\'',
    '    npx -y @zeampass/client --refund',
    '',
    'With no arguments it runs as an MCP stdio server.',
    'Without a key: --tools, and --call of a free tool; --call of a paid tool prints the seller\'s terms and exits 1.',
    '',
    'Env: PASS_PRIVATE_KEY, PASS_MCP_URL, PASS_LINE=auto|on|off, PASS_MAX_SPEND (micro-USD, 0 = no cap),',
    '     PASS_DEPOSIT_MULTIPLIER (default 40, minimum 3), PASS_LINE_AHEAD_MS (default 2000: line time kept ahead of a call),',
    '     PASS_GRANT, PASS_SALT, PASS_ASSET, PASS_RPC_URL, PASS_STATE_DIR,',
    '     PASS_SESSION=auto|on|off, PASS_SESSION_ESCROW and PASS_SESSION_FACTORY (the MPP session escrow this client may pay into, and its payee factory).',
    '     Renamed from x402-mcp-bridge: every X402_ name still works, and so does the tool name x402_fetch.',
    '',
    '  --help, --version   print this, or the version, and exit; neither contacts a server.',
    '  --refund            the seller sends back the unspent balance and the unburned line time.',
    '  --refund --self-send  a signed refund, sent from this key at its own gas.',
    '  --refund --exit     leave an MPP session channel without the seller: the close request, then after the grace period the withdrawal.',
    '  --refund --channel <id>  ask for that channel by name: the seller refunds it only to a proof signed by its payer.',
    '                      A session channel named so is the only one left; the others are not touched.',
    '',
  ].join('\n'))
  process.exit(0)
}

if (has('--lms-new')) {
  const given = flag('--lms-new')
  const height = given === null || given === '' || given.startsWith('--') ? PAYER_HEIGHT : /^\d+$/.test(given) ? Number(given) : NaN
  if (!(height in HEIGHT_TYPES)) {
    process.stderr.write(`--lms-new takes a height of 5, 10, 15 or 20 (default ${PAYER_HEIGHT}); "${given}" is not one. Nothing was made.\n`)
    process.exit(2)
  }
  process.stdout.write(lmsNew({ height, lmsDir: lmsDirOf() }))
  process.exit(0)
}

const keyProblem = (k) => {
  if (/^0x[0-9a-fA-F]{64}$/.test(k)) return null
  if (/\.\.\.|…|[<>]/.test(k)) return 'it is the placeholder from an example, not a key'
  if (/^[0-9a-fA-F]{64}$/.test(k)) return 'it has no 0x in front'
  const hex = /^0x([0-9a-fA-F]*)$/.exec(k)
  if (hex) return `it has ${hex[1].length} hex digits after 0x, and a key has 64`
  return 'it is not 0x followed by 64 hex digits'
}
const KEY_PROBLEM = KEY ? keyProblem(KEY) : null
let LMS = null
try { LMS = lmsPlan(process.env, { key: KEY, keyName: KEY_NAME, cardPayer: setting('PAYER_ADDRESS') }) } catch (e) {
  log(`${e.message} Nothing was called.`)
  process.exit(1)
}
const KEYLESS = !LMS && (!KEY || KEY_PROBLEM !== null)
const NEEDS_KEY = has('--refund') || (has('--call') && isFetchTool(flag('--call')))
if (KEY_PROBLEM && (has('--call') || has('--refund'))) {
  log(`${KEY_NAME} is set and is not a key: ${KEY_PROBLEM}. Nothing was called.`)
  log('A key is 0x followed by 64 hex digits. It stays on this machine and is never sent anywhere.')
  process.exit(1)
}
if (KEYLESS && NEEDS_KEY) {
  log(`set PASS_PRIVATE_KEY to a 0x-prefixed 32-byte key: ${has('--refund') ? '--refund' : flag('--call')} signs with it. It stays on this machine;`)
  log('it signs payment vouchers locally and is never sent anywhere.')
  process.exit(1)
}
if (KEY_PROBLEM) log(`${KEY_NAME} is set and is not a key: ${KEY_PROBLEM}. Running as if there were none.`)
if (KEYLESS) log('no key: serving the catalog and the free tools; a paid call returns the quote, which says what a key needs')
const keyAccount = KEYLESS || LMS ? null : privateKeyToAccount(KEY)
const chainId = Number(String(NETWORK).split(':')[1])
const chain = Object.values(chains).find((c) => c?.id === chainId)
if (!chain) { log(`unknown network ${NETWORK}`); process.exit(1) }

const stateDir = KEYLESS ? mkdtempSync(join(tmpdir(), 'pass-client-keyless-')) : setting('STATE_DIR') ??
  join(homedir(), '.x402-mcp-bridge', new URL(UPSTREAM).host, (LMS ? LMS.payer.address : keyAccount.address).toLowerCase())
mkdirSync(stateDir, { recursive: true })
let account = keyAccount
let voucherAccount = null
if (LMS) {
  try {
    account = openAccount(LMS.payer, { lmsDir: lmsDirOf(), chainId, log })
    voucherAccount = LMS.voucher ? openAccount(LMS.voucher, { lmsDir: lmsDirOf(), chainId, log }) : null
  } catch (e) { log(`the LMS key could not be opened: ${e.message} Nothing was called.`); process.exit(1) }
  log(`paying as the LMS account ${account.address}${voucherAccount ? `, its session vouchers signed by ${voucherAccount.address}` : ''} (experimental): MPP sessions and charges, and x402 exact; no x402 batch-settlement, and no transaction is sent from it`)
}

const readers = [
  ...(setting('RPC_URL') ? [setting('RPC_URL')] : []),
  ...(chain.rpcUrls?.default?.http ?? []),
  ...verifyReader(UPSTREAM),
]
const pub = createPublicClient({ chain, transport: fallback(readers.map(u => http(u))) })
log(`chain reads: ${readers.map(u => new URL(u).host).join(' -> ')}` +
  (setting('RPC_URL') ? '' : '  (set PASS_RPC_URL to put your own node first)'))

// An LMS key signs for the account that holds its root. A wrong address, or the payer's and the
// voucher's swapped, would spend leaves on signatures no contract accepts: stop before the first.
if (LMS) {
  for (const [a, name] of [[account, 'PASS_ACCOUNT'], [voucherAccount, 'PASS_VOUCHER_ACCOUNT']]) {
    if (!a) continue
    const held = await pub.readContract({ address: a.address, abi: parseAbi(['function root() view returns (bytes32)']), functionName: 'root' }).catch(() => null)
    if (held === null) log(`WARNING: the LMS key at ${a.address} (${name}) could not be read on ${NETWORK}: it is not deployed there, or the chain could not be reached. Its key is not checked against it.`)
    else if (String(held).toLowerCase() !== a.lms.publicKey.root.toLowerCase()) { log(`${name} is ${a.address}, which holds the LMS key ${held}; the seed, identifier and height set for it make ${a.lms.publicKey.root}. This key does not speak for that account. Nothing was called and no leaf was spent.`); process.exit(1) }
  }
}

if (has('--lms-withdraw')) {
  const out = (o, code) => { process.stdout.write(`${JSON.stringify(o, null, 2)}\n`); process.exit(code) }
  const no = (why) => out({ op: 'lms_withdraw_failed', why: `${why} Nothing was signed.` }, 1)
  if (!LMS) no('--lms-withdraw moves the USDC of an LMS account, and PASS_ACCOUNT names none.')
  const to = argv[argv.indexOf('--lms-withdraw') + 1]
  const given = argv[argv.indexOf('--lms-withdraw') + 2]
  if (!to || !isAddress(to, { strict: true })) no('--lms-withdraw takes the address the money goes to, and it is not one, or its capital letters do not match its checksum (a mistyped character).')
  if (given !== undefined && !given.startsWith('--') && !/^[1-9]\d*$/.test(given)) no(`the amount is a whole number of the token's smallest unit; "${given}" is not.`)
  const token = getAddress(WANT && isAddress(WANT, { strict: false }) ? WANT : chainId === 84532 ? '0x036CbD53842c5426634e7929541eC2318f3dCF7e' : '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')
  const accountAbi = parseAbi(['function root() view returns (bytes32)', 'function nonce() view returns (uint256)', 'function execute(uint256 deadline, address to, uint256 value, bytes data, bytes signature) returns (bytes)'])
  const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 amount) returns (bool)'])
  try {
    const root = await pub.readContract({ address: account.address, abi: accountAbi, functionName: 'root' })
    if (String(root).toLowerCase() !== account.lms.publicKey.root.toLowerCase()) no(`the account at ${account.address} holds the LMS key ${root}, and PASS_LMS_SEED and PASS_LMS_ID make ${account.lms.publicKey.root}: this key does not speak for it.`)
    const [nonce, held, at] = await Promise.all([pub.readContract({ address: account.address, abi: accountAbi, functionName: 'nonce' }), pub.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [account.address] }), pub.getBlock().then((b) => Number(b.timestamp))])
    const amount = given !== undefined && !given.startsWith('--') ? BigInt(given) : held
    if (amount === 0n) no(`${account.address} holds none of ${token}.`)
    if (amount > held) no(`${account.address} holds ${held} of ${token}, and ${amount} was asked for.`)
    const data = encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [getAddress(to), amount] })
    const deadline = BigInt(at + 3600)
    const signature = await account.signExecute({ nonce, deadline, to: token, value: 0n, dataHash: keccak256(data) })
    const call = encodeFunctionData({ abi: accountAbi, functionName: 'execute', args: [deadline, token, 0n, data, signature] })
    try { await pub.call({ to: account.address, data: call }) } catch (e) { out({ op: 'lms_withdraw_failed', why: `the signed call does not go through when simulated (${String(e?.shortMessage ?? e?.message ?? e).split('\n')[0].slice(0, 160)}). One leaf was spent; nothing was sent.` }, 1) }
    log(`signed: ${account.address} sends ${amount} of ${token} to ${getAddress(to)}. Send the transaction below from any wallet that holds ETH on this chain, within the hour; the account takes it once. It cannot be taken back: until it is sent or the hour is over, anyone who holds it can send it, and signing another withdrawal does not cancel this one unless the other is sent first.`)
    out({ op: 'lms_withdraw_signed', account: account.address, token, to: getAddress(to), amount: String(amount), nonce: String(nonce), deadline: new Date(Number(deadline) * 1000).toISOString(), leavesLeft: account.lms.left(), transaction: { to: account.address, data: call, value: '0' } }, 0)
  } catch (e) { no(`the account could not be read or the call signed (${String(e?.shortMessage ?? e?.message ?? e).split('\n')[0].slice(0, 200)}).`) }
}

let chosenAccept = null
let capBlocked = false
let capWhy = null
const blockedBy = (why, needed = null) => {
  capBlocked = true
  capWhy = { message: why, ...(needed !== null ? { needed: String(needed) } : {}) }
  throw new Error(why)
}
const forCall = new AsyncLocalStorage()
let callEnded = false
const selector = selectorFor(WANT, (a) => {
  chosenAccept = a
  const running = forCall.getStore()
  if (running && !running()) { callEnded = true; throw new Error('the call this line time was for has ended. Nothing was signed.') }
  if (leaving) throw new Error('the Pass client is exiting. Nothing was signed.')
  if (!overCap(a?.amount, a?.scheme === PREFERRED)) return
  blockedBy(`this payment of ${a.amount} would pass PASS_MAX_SPEND. Nothing was signed.`)
}, log)

const storage = new FileClientChannelStorage({ directory: stateDir })
let channelId = null
let channelGuessed = false
let heldBefore = null
const payingKey = () => `${String((cardSigner ?? account)?.address ?? '').toLowerCase()} ${EFFECTIVE_SALT}`
const watchedStorage = {
  get: (k) => storage.get(k),
  delete: (k) => storage.delete(k),
  set: async (k, ctx) => {
    channelId = k
    channelGuessed = false
    rememberPayingChannel(stateDir, UPSTREAM, payingKey(), String(k).toLowerCase())
    const prev = await storage.get(k).catch(() => undefined)
    if (heldBefore && !heldBefore.has(k)) heldBefore.set(k, BigInt(prev?.balance ?? 0))
    noteBilled(prev, ctx)
    return storage.set(k, ctx)
  },
}

const depositPolicy = { depositMultiplier: Number(setting('DEPOSIT_MULTIPLIER') ?? 40) }
const floor = { micro: 0 }
const raiseToFloor = floorStrategy(floor)
const cappedDeposit = (ctx) => {
  const raised = raiseToFloor(ctx)
  const wanted = Number(raised ?? ctx.depositAmount)
  if (!overCap(wanted)) return raised
  const floored = raised !== undefined || /^0x(833589fcd6edb6e08f4c7c32d4f71b54bda02913|036cbd53842c5426634e7929541ec2318f3dcf7e)$/i.test(String(ctx.paymentRequirements?.asset ?? ''))
  const need = Math.max(Number(ctx.minimumDepositAmount ?? 0), floored && floor.micro > 0 ? floor.micro : 0)
  const fit = Math.floor(unitsOf(MAX_SPEND - spentMicroUSD - fetchSpent))
  const deposit = Math.max(need, Math.min(wanted, fit))
  if (overCap(deposit)) blockedBy(`paying ${ctx.requestAmount} takes a channel deposit of at least ${need}, which would pass PASS_MAX_SPEND. Nothing was signed. A deposit counts toward PASS_MAX_SPEND when it is signed.`, need)
  log(`PASS_MAX_SPEND leaves room for a deposit of ${deposit}, not ${wanted}: depositing that`)
  return String(deposit)
}

const MAX_SPEND = Number(setting('MAX_SPEND') ?? 10_000_000)
let fetchSpent = 0
let capReached = false
const signedBy = new WeakMap()
let signedUnits = 0
let paidUnits = 0
let creditUnits = 0
const depositBy = new WeakMap()
let spentMicroUSD = 0
let quoteMicroUSD = null
let spendUnit = 'micro-USD'

const quoteFromTerms = (j) => {
  for (const c of [j?.rate?.deposit?.tickQuoteMicroUSD, j?.rate?.tickQuoteMicroUSD,
                   j?.rate?.microUSDPerCall, j?.rate?.microUSDPerBlock, j?.quoteMicroUSD]) {
    const n = Number(c)
    if (Number.isFinite(n) && n > 0) return n
  }
  return null
}

const quotedUnits = () => {
  const asset = String(chosenAccept?.asset ?? '').toLowerCase()
  const row = [...(tickAccepts?.accepts ?? []), ...(accepts?.accepts ?? [])].find((r) => String(r.asset ?? '').toLowerCase() === asset)
  return Number(row?.amount ?? chosenAccept?.amount ?? 0)
}

const microUSDOf = (units) => {
  const quoted = quotedUnits()
  if (quoteMicroUSD === null || !(quoted > 0)) return units
  return units * (quoteMicroUSD / quoted)
}

const unitsOf = (micro) => {
  const quoted = quotedUnits()
  if (quoteMicroUSD === null || !(quoted > 0)) return micro
  return micro * (quoted / quoteMicroUSD)
}

const overCap = (units, fromCredit = false) => {
  const n = Number(units)
  if (!MAX_SPEND || !Number.isFinite(n) || !(n > 0)) return false
  return spentMicroUSD + fetchSpent + microUSDOf(fromCredit ? Math.max(0, n - creditUnits) : n) > MAX_SPEND
}
const roomMicro = () => (MAX_SPEND ? MAX_SPEND - spentMicroUSD - fetchSpent + microUSDOf(creditUnits) : Infinity)

const chargedIn = (ctx) => Number(BigInt(ctx?.chargedCumulativeAmount ?? 0))

const thisCall = { deposit: 0, charged: 0 }
const usdOf = (units) => {
  const micro = Math.round(microUSDOf(units))
  return `$${(micro / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')} (${micro} micro-USD)`
}

const noteSigned = ({ paymentPayload, selectedRequirements }) => {
  const d = paymentPayload?.payload?.type === 'deposit' ? Number(paymentPayload.payload.deposit?.amount) : 0
  if (Number.isFinite(d) && d > 0) {
    depositBy.set(paymentPayload, d)
    thisCall.deposit += d
    creditUnits += d
    notePaid(d)
  }
  const n = Number(selectedRequirements?.amount)
  if (!Number.isFinite(n) || !(n > 0)) return
  if (selectedRequirements?.scheme !== PREFERRED) { notePaid(n); return }
  signedBy.set(paymentPayload, n)
  signedUnits += n
}

const notTaken = (out) => paymentNotTaken(out) || codeOf(out) === 'funding_requires_open_fee'

const unDeposit = (paymentPayload) => {
  const d = depositBy.get(paymentPayload)
  if (!d) return
  depositBy.delete(paymentPayload)
  thisCall.deposit = Math.max(0, thisCall.deposit - d)
  creditUnits = Math.max(0, creditUnits - d)
  paidUnits = Math.max(0, paidUnits - d)
  spentMicroUSD = Math.max(0, spentMicroUSD - microUSDOf(d))
}

const noteAnswer = ({ paymentPayload, result, settleResponse }) => {
  const accepted = paymentPayload?.accepted ?? chosenAccept
  if (accepted?.scheme !== PREFERRED) return
  if (settleResponse ? settleResponse.success !== false : !notTaken(result)) return
  signedUnits = Math.max(0, signedUnits - (signedBy.get(paymentPayload) ?? 0))
  signedBy.delete(paymentPayload)
  unDeposit(paymentPayload)
}

const noteBilled = (was, ctx) => {
  let mine = 0
  try {
    const charged = chargedIn(ctx)
    if (!Number.isFinite(charged)) return
    const rose = was ? charged - chargedIn(was) : charged
    mine = Math.max(0, Math.min(rose, signedUnits))
    signedUnits -= mine
    thisCall.charged += mine
  } catch {}
  const drawn = Math.min(mine, creditUnits)
  creditUnits -= drawn
  notePaid(mine - drawn)
}

const notePaid = (units) => {
  paidUnits += units
  const spent = microUSDOf(paidUnits)
  if (spent > spentMicroUSD) spentMicroUSD = spent
  if (!MAX_SPEND || capReached || spentMicroUSD < MAX_SPEND || creditUnits > 0) return
  capReached = true
  log(`SPEND CAP REACHED — this run has spent ${spentMicroUSD} ${spendUnit} against a cap of ` +
    `${MAX_SPEND}. Paying for nothing further. Raise or remove it with PASS_MAX_SPEND.`)
}

const saltOf = (raw) => {
  const v = String(raw).trim()
  if (/^0x[0-9a-fA-F]{64}$/.test(v)) return v
  return keccak256(toHex(v))
}

const CARD_PAYER = setting('PAYER_ADDRESS')
  ? getAddress(setting('PAYER_ADDRESS')) : null

const cardSigner = CARD_PAYER ? {
  address: CARD_PAYER,
  readContract: pub.readContract.bind(pub),
  signTypedData: () => {
    throw new Error(
      `this key spends ${CARD_PAYER}'s channel but cannot add funds to it — it is a ` +
      'spending key, not that wallet\'s key. Top up from the wallet that owns the channel.')
  },
} : null

if (CARD_PAYER && account) {
  log(`spending ${CARD_PAYER}'s channel, authorized as ${account.address}`)
  log('this key can spend that channel and return it; it cannot move the money elsewhere')
}

const payments = KEYLESS ? null : paymentsFor({ signer: cardSigner ?? account, pub, network: NETWORK, selector, batch: {
    depositPolicy,
    depositStrategy: cappedDeposit,
    storage: watchedStorage,
    ...(CARD_PAYER ? { payerAuthorizer: account.address, voucherSigner: toClientEvmSigner(account, pub) } : {}),
    ...(setting('SALT') ? { salt: saltOf(setting('SALT')) } : {}),
  } })
payments?.onAfterPaymentCreation(noteSigned)

const bare = withAgent(unhurried())
const net = withGrant(bare, GRANT, UPSTREAM)

const budget = {
  allows: (units) => !MAX_SPEND || spentMicroUSD + fetchSpent + units <= MAX_SPEND,
  spend: (units) => { fetchSpent += units },
}
const SESSION_MODE = (setting('SESSION') ?? 'auto').toLowerCase()
let sessions = null
if (!KEYLESS && !cardSigner) {
  try {
    if (!SESSION_MODES.includes(SESSION_MODE)) throw new Error(`PASS_SESSION is ${SESSION_MODES.join(', ')}; it is set to ${SESSION_MODE}`)
    sessions = makeSessions({ signer: account, voucherSigner: voucherAccount, pub, network: NETWORK, mode: SESSION_MODE, budget, log,
      trust: sessionTrust({ chainId, escrows: setting('SESSION_ESCROW'), factories: setting('SESSION_FACTORY') }),
      depositMultiplier: depositPolicy.depositMultiplier, baseSalt: setting('SALT') ? saltOf(setting('SALT')) : null,
      relayUrl: setting('RELAY_URL') || undefined, relayFetch: bare, split: splitHint(setting('SESSION_SPLIT')), maxMicroUSD: MAX_SPEND })
  } catch (e) { log(`${e.message}. Nothing was called.`); process.exit(1) }
  if (SESSION_MODE !== 'off' && sessions.trust.any) log(`MPP sessions: pays into ${sessions.trust.list.map((e) => `${e.escrow} (${e.from})`).join(', ')}`)
}
const reached = new Map()
const mcpAt = async (url) => {
  if (!reached.has(url)) {
    const c = readsPaymentOnly(new Client({ name: NAME, version: VERSION }))
    reached.set(url, c.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: net })).then(() => c))
  }
  return reached.get(url)
}
const sessionRoute = (r) => {
  if (r.resource?.transport === 'http') return httpTransport({ fetchFn: net, url: r.resource.url, method: r.resource.method ?? 'POST', network: NETWORK })
  if (r.resource?.transport === 'mcp') return mcpTransport({ callTool: async (p) => (await mcpAt(r.resource.url)).callTool(p), name: r.resource.tool, network: NETWORK })
  return null
}
const termsURL = new URL('/.well-known/x402', UPSTREAM).toString()

const seller = { time: null, lineUrl: null, refund: readSeller(stateDir, UPSTREAM).refund, tags: null }
const learnTerms = (t) => {
  if (!t || typeof t !== 'object') return
  learnFloor(floor, t)
  seller.time ??= timeFromTerms(t)
  seller.lineUrl ??= lineUrlOf(t)
  const r = refundUrlInTerms(t)
  if (r && !seller.refund) { seller.refund = r; rememberRefundUrl(stateDir, UPSTREAM, r) }
}

let accepts = null
let tickAccepts = null
const loadTerms = async () => {
  const r = await net(termsURL, { signal: AbortSignal.timeout(10_000) }).catch((e) => { throw new Error(`${termsURL} could not be reached (${e.message})`) })
  const j = await r.json().catch(() => null)
  if (!j || typeof j !== 'object' || (!r.ok && !Array.isArray(j.accepts))) throw new Error(`the seller publishes no terms document at ${termsURL} (it answered ${r.status}${r.ok ? ', not JSON' : ''})`)
  if (!Array.isArray(j.accepts) || !j.accepts.length) throw new Error(`the terms document at ${termsURL} lists no accepts`)
  learnTerms(j)
  accepts = { x402Version: j.x402Version ?? 1, accepts: j.accepts }
  tickAccepts = Array.isArray(j.tickAccepts) && j.tickAccepts.length
    ? { x402Version: j.x402Version ?? 1, accepts: j.tickAccepts }
    : accepts
  const q = quoteFromTerms(j)
  if (q !== null) {
    if (q !== quoteMicroUSD) log(`quote: ${q} micro-USD per call, from the seller's own terms`)
    quoteMicroUSD = q; spendUnit = 'micro-USD'
  } else if (quoteMicroUSD === null) {
    spendUnit = 'base units of the paid asset'
    log('quote: this server publishes no micro-USD price, so PASS_MAX_SPEND is read as base units of the asset, not dollars.')
  }
  return accepts
}
try { await loadTerms(); log(`terms cached from ${termsURL} — paying without probing`) }
catch (e) { log(`${e.message}; falling back to the terms in the seller's 402`) }

const EFFECTIVE_SALT = setting('SALT') ? saltOf(setting('SALT')) : `0x${'00'.repeat(32)}`
const channelConfigDeps = {
  signer: { address: (cardSigner ?? account)?.address },
  payerAuthorizer: CARD_PAYER ? account.address : undefined,
  voucherSigner: CARD_PAYER ? { address: account.address } : undefined,
  salt: EFFECTIVE_SALT,
}
const saltChannel = (reqs) => {
  try { return computeChannelId(buildChannelConfig(channelConfigDeps, reqs), reqs.network).toLowerCase() } catch { return null }
}
const channelForThisSalt = () => {
  if (KEYLESS || !accepts) return null
  const reqs = selectorFor(WANT)(accepts.x402Version, accepts.accepts)
  return reqs ? saltChannel(reqs) : null
}
const allChannelFiles = () => { try { return readdirSync(join(stateDir, 'client')).filter((n) => n.toLowerCase().endsWith('.json')) } catch { return [] } }
const ELSEWHERE = KEYLESS ? new Set() : channelsElsewhere(stateDir, UPSTREAM)
const channelFiles = () => allChannelFiles().filter((n) => !ELSEWHERE.has(n.replace(/\.json$/i, '').toLowerCase()))
const SALT_CHANNEL = channelForThisSalt()
const PAID_CHANNEL = KEYLESS ? null : readSeller(stateDir, UPSTREAM).paying[payingKey()] ?? null
const paidFile = typeof PAID_CHANNEL === 'string' ? allChannelFiles().find((n) => n.toLowerCase() === `${PAID_CHANNEL.toLowerCase()}.json`) : null
if (SALT_CHANNEL) {
  if (allChannelFiles().some((n) => n.toLowerCase() === `${SALT_CHANNEL}.json`)) channelId = SALT_CHANNEL
} else if (paidFile) {
  channelId = paidFile.replace(/\.json$/i, '')
} else {
  const f = channelFiles()[0]
  if (f) { channelId = f.replace(/\.json$/i, ''); channelGuessed = true }
}

const derivedChannel = async () => {
  if (KEYLESS) return null
  let id = SALT_CHANNEL
  if (!id) {
    const probe = untilAnswered(new Client({ name: NAME, version: VERSION }), { signal: () => AbortSignal.timeout(30_000) })
    try {
      await probe.connect(new StreamableHTTPClientTransport(new URL(UPSTREAM), { fetch: hearingMcp(net, (u) => { seller.refund = u; rememberRefundUrl(stateDir, UPSTREAM, u) }, learnTerms) }))
      const tools = (await probe.listTools()).tools ?? []
      const tagged = tools.filter((t) => t._meta?.[PRICE_META])
      const paid = tagged.length ? tagged.filter((t) => !t._meta[PRICE_META].free) : tools
      const pick = paid.find((t) => t.name === 'buy_time') ?? paid[0]
      const time = pick?.name === 'buy_time' ? timeOf(pick._meta?.[PRICE_META]) : null
      const out = pick ? await probe.callTool({ name: pick.name, arguments: time ? buyFor({ wantMs: 2000, time }).args : {} }) : null
      const b = bodyOf(out)
      const reqs = Array.isArray(b?.accepts) && b.accepts.length ? selectorFor(WANT)(b.x402Version ?? 1, b.accepts) : null
      id = reqs ? saltChannel(reqs) : null
    } catch { id = null } finally { await probe.close().catch(() => {}) }
  }
  if (!id) return null
  const w = await withdrawable(pub, storage, id)
  return w.balance > 0n ? w : null
}

const elsewhere = () => {
  const away = allChannelFiles().length - channelFiles().length
  const other = channelFiles().length
  return `${away ? `; ${stateDir} holds ${away} channel(s) paid at other sellers, refunded with --refund and that seller's PASS_MCP_URL` : ''}${other ? `; it holds ${other} channel(s) no run recorded here for this key and PASS_SALT, refunded with --refund and the key and PASS_SALT that paid them, or with --refund --channel <id>` : ''}`
}

if (has('--refund')) {
  const selfSend = has('--self-send')
  if (selfSend && account.lms) {
    process.stderr.write(`--self-send is refused: ${SELF_SEND} Nothing was asked.\n`)
    process.exit(2)
  }
  const named = flag('--channel')
  if (named !== null && !/^0x[0-9a-fA-F]{64}$/.test(named)) {
    process.stderr.write(`--channel takes a channel id, 0x and 64 hex digits; "${named}" is not one. Nothing was asked.\n`)
    process.exit(2)
  }
  const namedId = named === null ? null : named.toLowerCase()
  const session = namedId && sessions ? await sessions.sessionOf(stateDir, namedId) : null
  const left = sessions && (!namedId || session) ? await sessions.leave({ dir: stateDir, origin: sellerOf(UPSTREAM), channelId: namedId, transportFor: sessionRoute, forced: has('--exit'), selfSend,
    wallet: selfSend ? createWalletClient({ account, chain, transport: http(setting('RPC_URL') ?? chain.rpcUrls.default.http[0]) }) : null }) : []
  for (const a of left) {
    process.stdout.write(JSON.stringify(a, null, 2) + '\n')
    if (a.op === 'session_closed') log(`session channel ${a.channelId}: ${a.returned} returned, ${a.settled} paid to the seller${a.gas ? `; ${a.gas} of what returned paid the gas, in USDC` : ''}`)
    else if (a.op === 'session_exit_requested' && a.withdrawal) log(`session channel ${a.channelId}: close requested without the seller; the relay sends the withdrawal after ${a.readyAt ?? `the grace period (${a.graceSecs}s from the request's block)`} and takes ${a.gasMicroUSD} micro-USD of gas from what returns. Nothing more to send; --refund after that shows it closed${a.note ? `. ${a.note}` : ''}`)
    else if (a.op === 'session_exit_requested') log(`session channel ${a.channelId}: close requested without the seller; run --refund again after ${a.readyAt ?? `the grace period (${a.graceSecs}s from the request's block)`} to withdraw`)
    else if (a.op === 'session_exit_waiting' && (a.withdrawal || a.code)) log(`session channel ${a.channelId}: ${a.why}`)
    else if (a.op === 'session_exit_waiting') log(`session channel ${a.channelId}: the withdrawal can be sent after ${a.readyAt}; run --refund again then`)
    else log(`session channel ${a.channelId}: ${a.refusedWhy ? `the seller answered ${a.code} (${a.why}). ${a.refusedWhy}` : a.why}${a.op === 'session_close_failed' ? ' --refund --exit leaves without the seller: a close request through the relay, then the withdrawal after the grace period.' : ''}`)
  }
  const sessionsLeft = left.some((a) => a.op !== 'session_closed')
  if (named) {
    const id = namedId
    const held = await storage.get(id).catch(() => undefined)
    if (account.lms && lmsVoucherOwned(held, id, chainId, account) === false) {
      process.stderr.write(`${id} is not asked for: its voucher in ${stateDir} was not signed by the LMS key of ${account.address}, which cannot sign for it\n`)
      process.exit(2)
    }
    const signer = account.lms ? null : await voucherSigner(held, id, chainId)
    if (signer && signer !== account.address.toLowerCase()) {
      process.stderr.write(`${id} is not asked for: its voucher in ${stateDir} was signed by ${signer}, and this key, ${account.address}, cannot sign for it\n`)
      process.exit(2)
    }
    if (session) {
      const answered = left.some((a) => String(a.channelId).toLowerCase() === id)
      if (!answered) process.stderr.write(`${id} is an MPP session channel on ${session.escrow}: ${session.closed ? `its record in ${stateDir} shows it closed` : session.recorded ? `its record in ${stateDir} is not one this key, ${account.address}, opened at ${sellerOf(UPSTREAM)}` : `${stateDir} holds no record of it; run --refund or --refund --exit with the PASS_STATE_DIR that opened it`}. No x402 refund was asked for and no session channel was left.\n`)
      process.exit(answered ? (sessionsLeft ? 1 : 0) : 2)
    }
    channelId = id
    channelGuessed = false
    log(`asking for ${id}, named with --channel: the seller refunds it only to a proof signed by its payer`)
  } else if (!channelId || channelGuessed) {
    const d = await derivedChannel()
    if (d && d.withdrawable > 0n) {
      channelId = d.id
      channelGuessed = false
      rememberPayingChannel(stateDir, UPSTREAM, payingKey(), d.id)
      log(`no run from ${stateDir} recorded the channel this key and PASS_SALT pay at ${sellerOf(UPSTREAM)}; the seller's terms give it as ${d.id}, from which the payer can withdraw ${d.withdrawable} (balance ${d.balance}, ${d.owed} claimed by or owed to the seller): asking for it`)
    } else if (d) {
      process.stderr.write(`nothing to refund at ${sellerOf(UPSTREAM)}: the channel this key and PASS_SALT pay there, ${d.id}, worked out from the seller's terms, holds nothing the payer can withdraw (balance ${d.balance}, ${d.owed} claimed by or owed to the seller). Nothing was asked${elsewhere()}\n`)
      process.exit(left.length ? (sessionsLeft ? 1 : 0) : 2)
    }
  }
  if (!channelId || channelGuessed) {
    if (!left.length) {
      process.stderr.write(`no channel to refund at ${sellerOf(UPSTREAM)} — nothing has been bought there with this key and salt${elsewhere()}\n`)
      process.exit(2)
    }
    process.exit(sessionsLeft ? 1 : 0)
  }
  if (!seller.refund) {
    try { learnTerms(await (await net(termsURL, { signal: AbortSignal.timeout(10_000) })).json()) } catch {}
  }
  const url = seller.refund ?? refundUrlBeside(UPSTREAM)
  log(`asking for the refund at ${url}`)
  let answer = await passRefund({ url, channelId, signer: account, payer: CARD_PAYER ? null : account, selfSend, relayUrl: setting('RELAY_URL') || undefined, maxMicroUSD: MAX_SPEND, budget, chainId, fetchFn: net, relayFetchFn: bare, log })
    .catch((e) => { if (!account.lms) throw e; return { op: 'refund_failed', code: 'lms_not_signed', why: String(e?.message ?? e) } })
  if (answer.op === 'refund_signed' && !account.lms) {
    const wallet = createWalletClient({ account, chain, transport: http(setting('RPC_URL') ?? chain.rpcUrls.default.http[0]) })
    answer = await sendSignedRefund({ answer, account, pub, wallet, storage, channelId, log }).catch((e) => ({ ...answer, sent: false, why: `${answer.why ?? ''} Could not send it from here: ${e?.shortMessage ?? e?.message}`.trim() }))
  }
  if (answer.op === 'refunded' && answer.channelState && answer.gasPaidBy !== 'you') {
    try {
      if (await rebaseChannel(storage, channelId, answer.channelState)) log(`channel rebased to ${answer.channelState.chargedCumulativeAmount} charged after the refund`)
    } catch (e) { log(`could not rebase the channel after the refund: ${e.message}`) }
  }
  process.stdout.write(JSON.stringify(answer, null, 2) + '\n')
  if (answer.op === 'refunded') {
    if (answer.returnedMicroUSD !== undefined) log(`returned ${answer.returnedMicroUSD} micro-USD, gas ${answer.gasMicroUSD ?? 0} micro-USD${answer.gasPaidBy === 'you' ? ' paid in ETH by this key' : ''}${answer.timeReturnedMs ? `, ${answer.timeReturnedMs} ms of unburned line time included` : ''}`)
    process.exit(sessionsLeft ? 1 : 0)
  }
  if (answer.code === 'nothing_to_return') {
    const left = Number(answer.leftMicroUSD ?? 0)
    log(left > 0
      ? `nothing comes back: ${left} micro-USD is left and sending it costs ${answer.gasMicroUSD ?? '?'} micro-USD of gas. --refund --self-send gets a signed refund of all of it to send at your own gas.`
      : 'nothing comes back: this channel holds nothing')
    process.exit(left > 0 || sessionsLeft ? 1 : 0)
  }
  if (answer.op === 'refund_signed') {
    log('the refund is signed and yours to send: any wallet on Base can send the transaction above')
    process.exit(1)
  }
  if (answer.code === 'session_channel') {
    log(`the seller says ${channelId} is an MPP session channel: --refund with the PASS_STATE_DIR that opened it closes it, and --refund --exit leaves it without the seller`)
    process.exit(1)
  }
  process.stderr.write([
    '',
    'The exit that always works needs nothing from the seller:',
    '  initiateWithdraw(config, amount)   then, after the delay, finalizeWithdraw(config)',
    'The escrow gates withdrawal to you alone, so your unspent collateral is safe either way.',
    '',
  ].join('\n'))
  process.exit(1)
}

const heard = new AsyncLocalStorage()
const asked = new AsyncLocalStorage()
const plain = untilAnswered(new Client({ name: NAME, version: VERSION }), {
  heard: (r) => { const s = heard.getStore(); if (s) s.raw = r },
  signal: () => asked.getStore() ?? null,
})
const whole = async (fn) => {
  const s = { raw: null }
  const out = await heard.run(s, fn)
  if (!s.raw || !out) return out
  return { ...s.raw, isError: out.isError ?? s.raw.isError }
}

const upstream = KEYLESS
  ? { connect: (t) => plain.connect(t), listTools: () => plain.listTools(),
      callTool: (name, args) => plain.callTool({ name, arguments: args ?? {} }) }
  : wrapMCPClientWithPayment(plain, payments, { autoPayment: true }).onAfterPayment(noteAnswer)
const callFree = (name, args) => whole(() => upstream.callTool(name, args))
const callPaid = (name, args, payload) => whole(() => upstream.callToolWithPayment(name, args, payload))
const callOnLineRaw = (name, args, credential) => plain.callTool({ name, arguments: args, _meta: { [LINE_META]: credential } })

const hearing = hearingMcp(net, (u) => { seller.refund = u; rememberRefundUrl(stateDir, UPSTREAM, u) }, learnTerms)
await upstream.connect(new StreamableHTTPClientTransport(new URL(UPSTREAM), { fetch: hearing }))
log(KEYLESS ? `catalog from ${UPSTREAM}, paying nothing` : `paying as ${account.address} -> ${UPSTREAM}`)

const learnTools = (tools) => {
  seller.tags = new Map(tools.map((t) => [t.name, t._meta?.[PRICE_META] ?? null]))
  seller.time ??= timeOf(seller.tags.get('buy_time'))
}
const tagOf = async (name) => {
  if (!seller.tags) { try { learnTools((await upstream.listTools()).tools) } catch { seller.tags = new Map() } }
  return seller.tags.get(name) ?? null
}

let paymentQueue = Promise.resolve()
const oneAtATime = (fn) => {
  const run = paymentQueue.then(fn, fn)
  paymentQueue = run.then(() => {}, () => {})
  return run
}
const payFirst = (name, args) => oneAtATime(() => payNow(name, args))

let coldStart = !channelId
if (coldStart && !KEYLESS) log('no local channel state — probing once to learn where this channel stands')

const available = async () => {
  if (!channelId) return null
  try {
    const c = await storage.get(channelId)
    if (!c?.balance || c.chargedCumulativeAmount === undefined) return null
    return Number(BigInt(c.balance) - BigInt(c.chargedCumulativeAmount))
  } catch { return null }
}

const deposited = async () => {
  if (!channelId) return 0n
  try { return BigInt((await storage.get(channelId))?.balance ?? 0) } catch { return 0n }
}

const needsTopUp = async (terms) => {
  if (!terms?.accepts?.length) return false
  const left = await available()
  if (left === null) return false
  const asset = String(chosenAccept?.asset ?? '').toLowerCase()
  const row = terms.accepts.find(r => String(r.asset ?? '').toLowerCase() === asset) ?? terms.accepts[0]
  return BigInt(left) < BigInt(row.amount ?? 0)
}

const PROBE_FRESH_MS = 10_000
let probed = null
const probedFor = (name, args) => {
  const p = probed
  probed = null
  if (!p || p.name !== name || p.args !== JSON.stringify(args) || Date.now() - p.at > PROBE_FRESH_MS) return null
  return upstream.extractPaymentRequiredFromResult?.(p.out) ?? null
}
const payFromProbe = async (name, args, required) => callPaid(name, args, await payments.createPaymentPayload(required))

const noLine = (name) => {
  const why = line.buyWhy ?? line.why ?? 'no line time could be had'
  log(`${name}: PASS_LINE=on and no line could be had (${why}); a time tool is never paid per call under PASS_LINE=on`)
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({
    error: 'pass_client_no_line', tool: name, why, msRemaining: Math.max(0, Math.round(line.msRemaining)),
    message: `${name} is sold by time, and with PASS_LINE=on it rides a line and is never paid per call. No line could be had (${why}), so the call did not complete and nothing was paid per call. Try again, or set PASS_LINE=auto to pay its per-call price when no line can be had.` }) }] }
}

const exitingAnswer = () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({
  error: 'pass_client_exiting', message: 'The Pass client is exiting: this call was not paid for or sent.' }) }] })

const belowFloor = (body) => learnFloor(floor, body) || floor.micro > Number(body?.depositMicroUSD ?? Infinity)

const atFloor = async (out, name, args) => {
  if (codeOf(out) !== 'funding_requires_open_fee' || !belowFloor(bodyOf(out))) return out
  log(`the seller's deposit floor is ${floor.micro} micro-USD: depositing that`)
  return callFree(name, args)
}

const payNow = async (name, args) => {
  if (KEYLESS) return callFree(name, args)
  if (leaving) return exitingAnswer()
  if (coldStart) {
    coldStart = false
    const required = probedFor(name, args)
    return atFloor(required ? await payFromProbe(name, args, required) : await callFree(name, args), name, args)
  }
  const buying = name === 'buy_time'
  if (buying && !seller.time) await tagOf('buy_time')
  const buyMicro = buying ? askedMicro(seller.time, args, Number(tickAccepts?.accepts?.[0]?.amount)) : null
  let terms = buying ? timeTerms(tickAccepts, buyMicro) : accepts
  let funding = !buying
  if (buying && await needsTopUp(terms)) {
    log('the collateral is below this purchase: it carries a deposit on the funding row')
    terms = timeTerms(accepts, buyMicro)
    funding = true
  }
  if (!terms) {
    const required = probedFor(name, args)
    return atFloor(required ? await payFromProbe(name, args, required) : await callFree(name, args), name, args)
  }
  for (const attempt of [1, 2]) {
    try {
      const payload = await payments.createPaymentPayload(terms)
      const out = await callPaid(name, args, payload)
      const code = codeOf(out)
      if (code === 'funding_requires_open_fee') {
        const raised = belowFloor(bodyOf(out))
        if (raised || !funding) {
          log(raised ? `the seller's deposit floor is ${floor.micro} micro-USD: depositing that` : 'the seller wants this deposit on the funding row')
          if (buying) terms = timeTerms(accepts, buyMicro)
          funding = true
          continue
        }
      }
      if (explainPermit2(out)) return out
      if (paymentRefused(out)) {
        log('payment refused as stale — dropping the local channel record and resyncing')
        if (channelId) { try { await watchedStorage.delete(channelId) } catch {} }
        return callFree(name, args)
      }
      return out
    } catch (e) {
      if (asked.getStore()?.aborted || capBlocked) throw e
      if (attempt === 2) { log(`pay-first failed twice (${e.message}); paying on the seller's 402`); return callFree(name, args) }
      try { await loadTerms() } catch {}
    }
  }
}

const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'
let approvalToldFor = null
const explainPermit2 = (out) => {
  if (!/permit2_allowance_required/.test(String(codeOf(out) ?? ''))) return false
  const token = chosenAccept?.asset
  if (!token || approvalToldFor === token) return true
  approvalToldFor = token
  const per = Number(chosenAccept?.amount ?? 0)
  const suggested = per > 0 ? BigInt(Math.ceil(per * depositPolicy.depositMultiplier * 4)) : 0n
  log(`${token} moves through Permit2 and your wallet has not approved it.`)
  log(`  send once, from your wallet:  approve(${PERMIT2}, ${suggested || '<amount>'})  on ${token}`)
  return true
}

if (!KEYLESS) log(`channel state in ${stateDir}`)

const LINE_MODE = (setting('LINE') ?? 'auto').toLowerCase()
const AUTO_FAST_RUN = Number(setting('AUTO_FAST_RUN') ?? 2)
const AUTO_GAP_MS = Number(setting('AUTO_GAP_MS') ?? 10_000)
const AHEAD_MS = Number(setting('LINE_AHEAD_MS') ?? 2000)
const IDLE_MS = Number(setting('LINE_IDLE_MS') ?? 1000)
const EXIT_WAIT_MS = Number(setting('EXIT_WAIT_MS') ?? 30_000)
let leaving = false

const line = { credential: null, channel: null, msRemaining: 0, readAt: 0, metering: false, opening: null, offTimer: null, buys: 0, riding: 0, calls: 0, keeper: null, slowestBuyMs: 0, slowestDepositMs: 0, depositNext: false, capped: false, release: null, why: null, buyWhy: null }
const meterReads = (ms) => { line.msRemaining = Number(ms); line.readAt = Date.now() }
const margin = () => marginFor(AHEAD_MS, slowestFor({ plainMs: line.slowestBuyMs, depositMs: line.slowestDepositMs, depositNext: line.depositNext }))
const rate = { lastCallAt: 0, run: 0 }
const lineUrl = () => seller.lineUrl ?? lineUrlBeside(UPSTREAM)

const callsKeepComing = () => {
  const now = Date.now()
  const gap = rate.lastCallAt ? now - rate.lastCallAt : Infinity
  rate.lastCallAt = now
  rate.run = gap <= AUTO_GAP_MS ? rate.run + 1 : 1
  return rate.run >= AUTO_FAST_RUN
}

const dropLine = (why) => {
  if (line.offTimer) { clearTimeout(line.offTimer); line.offTimer = null }
  const credential = line.credential
  if (credential) log(`line let go (${why})`)
  line.credential = null
  line.channel = null
  line.metering = false
  return credential
}

let closing = Promise.resolve()
const letGo = (why, { leaving = false } = {}) => {
  if (line.riding > 0 && !leaving) { line.release = why; return closing }
  line.release = null
  const credential = dropLine(why)
  if (!credential) return closing
  closing = closing.then(async () => {
    await lineOp({ url: lineUrl(), op: 'off', credential, fetchFn: net }).catch(() => {})
    await lineOp({ url: lineUrl(), op: 'close', credential, fetchFn: net }).catch(() => {})
  })
  return closing
}

const touch = () => {
  if (line.offTimer) clearTimeout(line.offTimer)
  line.offTimer = null
  if (line.riding > 0) return
  line.offTimer = setTimeout(() => {
    line.offTimer = null
    if (!line.credential || !line.metering || line.riding > 0) return
    line.metering = false
    lineOp({ url: lineUrl(), op: 'off', credential: line.credential, fetchFn: net })
      .then((a) => { if (a.op === 'off') log(`meter off after ${IDLE_MS} ms idle; ${a.msRemaining ?? line.msRemaining} ms held`) })
      .catch(() => {})
  }, IDLE_MS)
  line.offTimer.unref?.()
}

let firstChannel = SALT_CHANNEL
const channelPaid = async () => {
  if (KEYLESS || firstChannel) return firstChannel
  if (channelId && !channelGuessed) return channelId
  if (!seller.time) await tagOf('buy_time')
  if (!seller.time) return null
  const args = buyFor({ wantMs: AHEAD_MS, time: seller.time }).args
  const out = await whole(() => plain.callTool({ name: 'buy_time', arguments: args })).catch(() => null)
  if (out) probed = { name: 'buy_time', args: JSON.stringify(args), out, at: Date.now() }
  const b = bodyOf(out)
  const reqs = Array.isArray(b?.accepts) && b.accepts.length ? selectorFor(WANT)(b.x402Version ?? 1, b.accepts) : null
  firstChannel = reqs ? saltChannel(reqs) : null
  return firstChannel
}

const holdLine = () => {
  if (line.credential) return Promise.resolve(true)
  if (line.opening) return line.opening
  if (KEYLESS) return Promise.resolve(false)
  line.opening = (async () => {
    const on = channelId && !channelGuessed ? channelId : await channelPaid()
    if (!on) return false
    const o = await openLine({ url: lineUrl(), channelId: on, signer: account, fetchFn: net })
    if (o.op !== 'opened') {
      line.why = `the line was not opened: ${o.code}${o.why ? ` (${o.why})` : ''}`
      log(`line not opened: ${o.code}${o.why ? ` (${o.why})` : ''}`)
      if (o.code === 'unknown_channel' && on === channelId && !channelGuessed) {
        log(`the seller does not know ${on}, the channel ${stateDir} last paid with this key and PASS_SALT: asking which channel they pay here`)
        channelGuessed = true
        firstChannel = null
      }
      return false
    }
    line.credential = o.credential
    line.channel = String(on).toLowerCase()
    line.metering = o.metering !== false
    meterReads(o.msRemaining ?? 0)
    log(`line open at ${lineUrl()}: ${line.msRemaining} ms on the meter`)
    return true
  })().finally(() => { line.opening = null })
  return line.opening
}

const meterOn = async () => {
  if (line.metering) return true
  const a = await lineOp({ url: lineUrl(), op: 'on', credential: line.credential, fetchFn: net })
  if (a.op === 'on') { line.metering = true; meterReads(a.msRemaining ?? line.msRemaining); return true }
  line.why = `the meter was not switched on: ${a.code}`
  if (LINE_GONE.has(a.code)) dropLine(a.code)
  return false
}

const offChannel = () => Boolean(line.credential && line.channel && channelId && !channelGuessed && line.channel !== String(channelId).toLowerCase())
const moveLine = () => {
  const from = line.channel
  const credential = dropLine(`time is bought on ${String(channelId).toLowerCase()}, not on ${from}`)
  if (!credential) return
  closing = closing.then(async () => {
    await lineOp({ url: lineUrl(), op: 'off', credential, fetchFn: net }).catch(() => {})
    await lineOp({ url: lineUrl(), op: 'close', credential, fetchFn: net }).catch(() => {})
  })
}

const buyTime = async (wantMs, enough = () => false, running = null) => {
  if (capReached) return false
  if (!seller.time) await tagOf('buy_time')
  if (!seller.time) return false
  if (offChannel()) {
    if (line.calls > 0) {
      log(`the line rides ${line.channel} but a purchase would go to ${String(channelId).toLowerCase()}: not buying time against a channel the line does not ride while a call runs on it`)
      return false
    }
    moveLine()
  }
  const room = roomMicro()
  const fitsMs = Number.isFinite(room) ? Math.floor(room / seller.time.rateMicro) * seller.time.rateMs : wantMs
  const buy = buyFor({ wantMs: Math.min(wantMs, fitsMs), time: seller.time, availableMicro: channelGuessed ? null : await available(), depositMultiplier: depositPolicy.depositMultiplier })
  let took = 0
  let carried = false
  let skipped = false
  let idle = false
  const out = await asked.run(null, () => oneAtATime(async () => {
    if (leaving || (running && !running())) { idle = true; return null }
    if (enough()) { skipped = true; return null }
    const held = await deposited()
    const heldOn = channelId
    heldBefore = new Map()
    const from = Date.now()
    try {
      const o = await forCall.run(running, () => payNow('buy_time', buy.args))
      const r = bodyOf(o)
      if (!o?.isError && Number.isFinite(Number(r?.msRemaining))) meterReads(r.msRemaining)
      return o
    } finally {
      took = Date.now() - from
      const before = heldBefore.get(channelId) ?? (channelId === heldOn ? held : 0n)
      heldBefore = null
      carried = (await deposited()) > before
    }
  }))
  if (idle) return null
  if (skipped) return true
  if (offChannel() && line.calls === 0) moveLine()
  const b = bodyOf(out)
  if (out?.isError || !b) { line.why = line.buyWhy = `buy_time failed: ${codeOf(out) ?? reasonFrom(out) ?? 'no answer'}`; log(line.why); return false }
  line.buys += 1
  if (carried) line.slowestDepositMs = Math.max(line.slowestDepositMs, took)
  else line.slowestBuyMs = Math.max(line.slowestBuyMs, took)
  const covered = await available()
  line.depositNext = covered !== null && covered < buyFor({ wantMs: 0, time: seller.time }).micro
  log(`bought ${b.boughtMs ?? buy.ms} ms of line time for ${buy.micro} micro-USD; ${line.msRemaining} ms on the meter`)
  return true
}

const ride = async (name, args, needMs = 0) => {
  line.riding += 1
  touch()
  try {
    return await rideLine(name, args, needMs)
  } finally {
    line.riding -= 1
    touch()
    if (line.riding === 0 && line.release !== null) { const why = line.release; line.release = null; letGo(why).catch(() => {}) }
  }
}

const topUp = async (wantMs, have) => {
  if (!seller.time) await tagOf('buy_time')
  if (!seller.time) return false
  const room = roomMicro()
  const fits = Number.isFinite(room) ? Math.floor(room / seller.time.rateMicro) * seller.time.rateMs : wantMs
  if (capReached || buyFor({ wantMs: 0, time: seller.time }).micro > room) {
    line.capped = true
    log(`PASS_MAX_SPEND is ${MAX_SPEND} and ${spentMicroUSD + fetchSpent} is spent: no more line time is bought; the call runs on the ${Math.round(have)} ms left`)
    return null
  }
  const blocked = capBlocked
  let why = null
  callEnded = false
  const ok = await buyTime(Math.min(wantMs, fits), () => lineLeft() > margin(), () => line.calls > 0 && !leaving).catch((e) => { why = e?.message ?? String(e); return false })
  if (capBlocked && !blocked) { capBlocked = blocked; line.capped = true; return null }
  if (ok === null || callEnded) { callEnded = false; log('no line time bought: the call it was for has ended'); return null }
  if (!ok) log(`could not buy more line time while a call runs${why ? ` (${why})` : ''}: it keeps running on the ${Math.round(Math.max(0, lineLeft()))} ms left`)
  return ok
}

const lineLeft = () => line.msRemaining - (line.calls > 0 ? Date.now() - line.readAt : 0)

const keeping = () => {
  if (line.calls++ === 0) {
    line.readAt = Date.now()
    line.keeper = keepAhead({ margin, left: lineLeft, buy: topUp })
  }
  return () => {
    if (--line.calls > 0) return
    line.keeper.stop()
    line.keeper = null
  }
}

const rideLine = async (name, args, needMs = 0) => {
  let out = null
  let want = Math.max(2 * margin(), Math.ceil(needMs * 1.25))
  let need = needMs > 0 ? want : MIN_BUY_MS
  for (let attempt = 0; attempt < 4; attempt++) {
    if (leaving) break
    if (!(await holdLine())) return null
    if (!(await meterOn())) { if (!line.credential) continue; return null }
    if (capReached && line.msRemaining <= 0) return lineSpent(name)
    const fill = line.msRemaining < need ? want : need
    for (let buys = 0; !capReached && line.msRemaining < fill && buys < 3; buys++) {
      const had = line.msRemaining
      const blocked = capBlocked
      let bought = false
      let stopped = null
      try { bought = await buyTime(Math.max(MIN_BUY_MS, want - had), () => line.msRemaining >= fill) } catch (e) { stopped = e }
      if (stopped && !(capBlocked && !blocked)) throw stopped
      if (!bought) {
        if (capBlocked && !blocked && line.msRemaining > 0) { capBlocked = blocked; line.capped = true; break }
        if (stopped) throw stopped
        if (had >= MIN_BUY_MS) break
        return null
      }
      if (line.msRemaining <= had) break
    }
    if (!line.credential) continue
    const kept = keeping()
    try { out = await callOnLineRaw(name, args, line.credential) } finally { kept() }
    const m = meterOf(out)
    if (m && Number.isFinite(Number(m.msRemaining))) meterReads(m.msRemaining)
    const code = codeOf(out)
    const cut = code ? null : bodyOf(out)
    if (code === 'out_of_time' || cut?.error === 'out_of_time') {
      const endedAt = Date.now()
      await oneAtATime(() => {})
      if (code && line.readAt <= endedAt) meterReads(bodyOf(out)?.msRemaining ?? 0)
      if (line.capped || capReached) {
        log(`${name} ended when its line ran out of time: PASS_MAX_SPEND stopped the Pass client buying more`)
        if (capReached) letGo('spend cap reached').catch(() => {})
        return capAnswer(`${name} ran until its line ran out of time and ended there unanswered: buying more time would go over the PASS_MAX_SPEND ceiling, so no more was bought. Raise it, set PASS_MAX_SPEND=0 to remove it, or restart the Pass client.`)
      }
    }
    if (cut?.error === 'out_of_time' && Number(cut.needsMs) > 0 && attempt < 3) {
      const ran = Number(m?.elapsedMs)
      want = Math.ceil(((Number.isFinite(ran) && ran > 0 ? ran : want) + Number(cut.needsMs)) * 1.5)
      need = want
      log(`${name} was cut with about ${cut.needsMs} ms still to run; buying up to ${want} ms and calling it again`)
      continue
    }
    if (code === 'meter_off') { line.metering = false; continue }
    if (code === 'out_of_time') {
      want *= 2
      log(`the line ran out of time on ${name}; buying ${want} ms and calling again`)
      continue
    }
    if (code && LINE_GONE.has(code)) { dropLine(code); continue }
    return out
  }
  return out
}

const reasonFrom = (out) => {
  const body = bodyOf(out)
  const why = body?.why ?? body?.message ?? body?.error ?? body?.code
  return typeof why === 'string' && why ? why.slice(0, 160) : null
}

const capFigures = () => ({ spentMicroUSD: spentMicroUSD + fetchSpent, capMicroUSD: MAX_SPEND })
const notPaid = (name) => log(`PASS_MAX_SPEND is ${MAX_SPEND} and ${spentMicroUSD + fetchSpent} is spent: ${name} was not paid for`)
const lineSpent = (name) => {
  notPaid(name)
  letGo('spend cap reached').catch(() => {})
  return capAnswer(`${name} was not sent: its line has no time left, and buying more would go over the PASS_MAX_SPEND ceiling, so none was bought. Raise it, set PASS_MAX_SPEND=0 to remove it, or restart the Pass client.`, { msRemaining: Math.max(0, Math.round(line.msRemaining)) })
}
const ridesPaidTime = (timed) => timed && LINE_MODE !== 'off' && (LINE_MODE === 'on' || Boolean(line.credential && line.msRemaining > 0))

const capAnswer = (message = 'This payment would go over the PASS_MAX_SPEND ceiling, so it was not made. ' +
  'Raise it, set PASS_MAX_SPEND=0 to remove it, or restart the Pass client.', more = {}) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({
  error: 'x402_bridge_spend_cap_reached',
  ...capFigures(),
  message, ...more }) }] })

const fetchCapped = (name, out) => {
  const b = bodyOf(out)
  if (b?.error !== 'x402_bridge_spend_cap_reached') return out
  notPaid(name)
  return { ...out, content: [{ type: 'text', text: JSON.stringify({ ...b, ...capFigures() }) }] }
}

const UPSTREAM_HOST = new URL(UPSTREAM).host
const fetchState = (url) => {
  if (url.host === UPSTREAM_HOST) return { dir: stateDir, storage, serial: oneAtATime, refund: '--refund' }
  const dir = setting('STATE_DIR') ? join(stateDir, 'hosts', url.host, account.address.toLowerCase()) : join(homedir(), '.x402-mcp-bridge', url.host, account.address.toLowerCase())
  return { dir, refund: `PASS_MCP_URL=${url.origin}${setting('STATE_DIR') ? ` PASS_STATE_DIR=${dir}` : ''} with --refund` }
}
const fetchTool = KEYLESS || cardSigner ? null : makeFetchTool({ signer: account, pub, network: NETWORK, grant: GRANT, seller: UPSTREAM, log, budget, stateFor: fetchState, depositMultiplier: depositPolicy.depositMultiplier, salt: setting('SALT') ? saltOf(setting('SALT')) : null, asset: WANT, sessions })

const sessionTools = new Map()
const bySession = (name, args, timed = false) => {
  if (!sessions || SESSION_MODE === 'off' || !sessions.trust.any || sessionTools.get(name) === 'none') return undefined
  return oneAtATime(async () => {
    if (SESSION_MODE !== 'on' && !sessions.holds(stateDir) && (await available()) > 0) return undefined
    const route = mcpTransport({ callTool: (p) => plain.callTool(p), name, args, network: NETWORK })
    let known = sessionTools.get(name)
    if (!known || Date.parse(known.offer.challenge.expires ?? '') - Date.now() < 30_000) {
      const first = await route.probe()
      if (!first.challenges.length && !Array.isArray(first.body?.accepts)) {
        if (!timed || !first.out?.isError) return first.out
        sessionTools.set(name, 'none')
        return undefined
      }
      const offers = sessions.usable(first.offers).sort((a, b) => (a.amount < b.amount ? -1 : 1))
      if (!offers.length) { sessionTools.set(name, 'none'); return undefined }
      known = { offer: offers[0], terms: first.body }
      sessionTools.set(name, known)
    }
    const { answer, error, message, ...facts } = await sessions.pay({ dir: stateDir, origin: new URL(UPSTREAM).origin, offer: known.offer, terms: known.terms, resource: { transport: 'mcp', url: UPSTREAM, tool: name }, send: route.send, signal: asked.getStore() ?? null })
    if (!error) return answer.out
    sessionTools.delete(name)
    if (error === 'x402_bridge_spend_cap_reached') {
      notPaid(name)
      return capAnswer(message)
    }
    log(`session: ${name} was not paid (${error}): ${message}`)
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error, message, ...facts }) }] }
  })
}

const callTool = async (name, args) => {
  if (leaving) return exitingAnswer()
  capBlocked = false
  capWhy = null
  let out
  try {
    out = await callWithin(name, args)
  } catch (e) {
    if (!capBlocked) throw e
  }
  if (!capBlocked) return out
  notPaid(name)
  return capWhy ? capAnswer(`${capWhy.message} Raise PASS_MAX_SPEND, set it to 0 to remove it, or restart the Pass client.`, capWhy.needed ? { needed: capWhy.needed } : {}) : capAnswer()
}

const cutAfterMs = (tag, out) => {
  const priced = Number(tag?.callMs)
  if (priced > 0) return priced
  const said = /needs more than the (\d+) ms its price buys/.exec(String(bodyOf(out)?.message ?? ''))
  return said ? Number(said[1]) : 0
}

const callWithin = async (name, args) => {
  if (isFetchTool(name) && fetchTool) return fetchCapped(name, await fetchTool(args, { signal: asked.getStore() ?? undefined }))
  if (capReached && name === 'buy_time') return capAnswer()
  if (KEYLESS) return callFree(name, args)
  if (name === 'buy_time') {
    const out = await payFirst(name, args)
    const b = bodyOf(out)
    if (!out?.isError && Number.isFinite(Number(b?.msRemaining))) meterReads(b.msRemaining)
    return out
  }
  const tag = await tagOf(name)
  const timed = isTimeTag(tag)
  if (capReached && !ridesPaidTime(timed)) return capAnswer()
  const fast = timed && LINE_MODE !== 'off' ? callsKeepComing() : false
  const riding = ridesPaidTime(timed)
  if (!riding) {
    const out = await bySession(name, args, timed)
    if (out !== undefined) return out
  }
  if (!timed || LINE_MODE === 'off') return payFirst(name, args)
  const worth = riding || fast
  if (LINE_MODE === 'on') line.why = line.buyWhy = null
  const unopened = worth && LINE_MODE === 'on' && channelId && !channelGuessed && !line.credential ? !(await holdLine()) && !channelGuessed : false
  if (worth && (!channelId || channelGuessed) && LINE_MODE === 'on' && !(await holdLine())) {
    log(`${name} is sold by time: buying time first, so this call rides a line`)
    await buyTime(AHEAD_MS)
  }
  if (worth && (channelId || line.credential) && !unopened) {
    const out = await ride(name, args)
    if (out) return out
  }
  if (capReached) return capAnswer()
  if (LINE_MODE === 'on') return leaving ? exitingAnswer() : noLine(name)
  const out = await payFirst(name, args)
  const code = codeOf(out)
  if ((code === 'out_of_time' || code === 'line_required') && channelId) {
    log(code === 'out_of_time' ? `${name} needs more than one block: calling it on a line` : 'the seller serves this channel on a line')
    const left = Number(bodyOf(out)?.needsMs) || 0
    const again = await ride(name, args, code === 'out_of_time' && left > 0 ? cutAfterMs(tag, out) + left : left)
    if (again) return again
  }
  return out
}

const told = typeof plain.getInstructions === 'function' ? plain.getInstructions() : null
const CLIENT_NOTE = KEYLESS
  ? 'You are connected through the ZEAM :: Pass client with no wallet key: the free tools work, and a paid call returns the seller\'s terms.'
  : 'You are connected through the ZEAM :: Pass client. It pays for paid tools from the wallet it was started with, and buys line time when a tool needs longer: do not call buy_time or line yourself. To take back what is unspent, the person runs the Pass client once with --refund. No payment steps are needed from you; the seller\'s payment instructions below are for clients that connect without it.'
const server = new Server({ name: NAME, title: 'ZEAM :: Pass client', version: VERSION }, { capabilities: { tools: {} }, instructions: told ? `${CLIENT_NOTE}\n\n${told}` : CLIENT_NOTE })
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const { tools } = await upstream.listTools()
  learnTools(tools)
  return { tools: fetchTool && !tools.some((t) => t.name === FETCH_TOOL.name) ? [...tools, FETCH_TOOL] : tools }
})
server.setRequestHandler(CallToolRequestSchema, (req, extra) => asked.run(extra?.signal ?? null, () => callTool(req.params.name, req.params.arguments ?? {})))

const within = (p, ms) => {
  let timer = null
  return Promise.race([p.then(() => true, () => true), new Promise((r) => { timer = setTimeout(() => r(false), Math.max(0, ms)) })])
    .finally(() => clearTimeout(timer))
}
const purchasesAnswered = async (until) => {
  for (let q = paymentQueue; ; q = paymentQueue) {
    if (!(await within(q, until - Date.now()))) return false
    if (q === paymentQueue) return true
  }
}
let exitCode = 0
let shuttingDown = null
const shutdown = (why, code = 0) => {
  exitCode = Math.max(exitCode, code)
  if (shuttingDown) return shuttingDown
  leaving = true
  line.keeper?.stop()
  shuttingDown = (async () => {
    if (!(await purchasesAnswered(Date.now() + EXIT_WAIT_MS))) {
      log(`a purchase was still unanswered after ${EXIT_WAIT_MS} ms (PASS_EXIT_WAIT_MS): letting the line go without its answer`)
    }
    await within(letGo(why, { leaving: true }), 3000)
    process.exit(exitCode)
  })()
  return shuttingDown
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(`${sig}: shutting down`))
for (const ev of ['end', 'close']) {
  process.stdin.on(ev, () => shutdown('stdin closed — whatever started us is gone'))
}
process.on('disconnect', () => shutdown('parent disconnected'))
const failedHard = (e) => {
  if (!leaving) log(`stopping on an error: ${e?.stack ?? e?.message ?? e}`)
  shutdown('stopping on an error', 1)
}
process.on('uncaughtException', failedHard)
process.on('unhandledRejection', failedHard)

const finish = (code) => shutdown('one-shot call finished', code)

if (has('--tools')) {
  try {
    const out = await upstream.listTools()
    process.stdout.write(JSON.stringify(out.tools.map(t => t.name), null, 2) + '\n')
  } catch (e) {
    log(`--tools failed: ${e.message}`)
    await finish(1)
  }
  await finish(0)
}

if (has('--call')) {
  const tool = flag('--call')
  if (!tool) { process.stderr.write('--call needs a tool name\n'); process.exit(2) }
  const rawArgs = argv[argv.indexOf('--call') + 2]
  let args = {}
  if (rawArgs && !rawArgs.startsWith('--')) {
    try { args = JSON.parse(rawArgs) }
    catch (e) { process.stderr.write(`--call arguments must be JSON: ${e.message}\n`); process.exit(2) }
  }
  const times = Math.max(1, Math.trunc(Number(flag('--times') ?? 1)) || 1)
  let failed = false
  for (let i = 0; i < times; i++) {
    try {
      thisCall.deposit = 0
      thisCall.charged = 0
      const out = await callTool(tool, args)
      if (thisCall.charged > 0 || thisCall.deposit > 0) log(`paid: charged ${usdOf(thisCall.charged)}${thisCall.deposit > 0 ? `, deposit ${usdOf(thisCall.deposit)}, its unspent balance is refundable` : ''}`)
      const text = out?.content?.[0]?.text
      process.stdout.write((typeof text === 'string' ? text : JSON.stringify(out)) + '\n')
      if (out?.isError) failed = true
      if (KEYLESS && out?.isError && Array.isArray(bodyOf(out)?.accepts)) log(`no key: ${tool} is a paid tool and was not paid for; the seller's terms are on stdout. Set PASS_PRIVATE_KEY to pay.`)
    } catch (e) {
      process.stderr.write(`call failed: ${e.message}\n`)
      failed = true
    }
  }
  await finish(failed ? 1 : 0)
}

await server.connect(new StdioServerTransport())
if (LINE_MODE === 'on' && channelId && !channelGuessed) await holdLine()
log(`up on stdio — line mode ${LINE_MODE}${channelId ? '' : ' (channel opens on your first call)'}` +
  ` | spend cap ${MAX_SPEND ? MAX_SPEND + ' ' + spendUnit : 'NONE (PASS_MAX_SPEND=0)'}` +
  ' | stops when stdin closes')

export const SETTINGS = ['PRIVATE_KEY', 'MCP_URL', 'UPSTREAM', 'NETWORK', 'ASSET', 'NAME', 'GRANT', 'STATE_DIR', 'RPC_URL', 'RELAY_URL', 'MAX_SPEND', 'DEPOSIT_MULTIPLIER', 'PAYER_ADDRESS', 'SALT', 'LINE', 'LINE_AHEAD_MS', 'LINE_IDLE_MS', 'EXIT_WAIT_MS', 'AUTO_FAST_RUN', 'AUTO_GAP_MS', 'SESSION', 'SESSION_ESCROW', 'SESSION_FACTORY', 'SESSION_SPLIT']

export const TAG = '[zeam-pass]'

// The LMS payer's settings (experimental). They are new, have no X402_ names, and are read here only.
export const LMS_SETTINGS = ['ACCOUNT', 'LMS_SEED', 'LMS_ID', 'LMS_HEIGHT', 'VOUCHER_ACCOUNT', 'VOUCHER_LMS_SEED', 'VOUCHER_LMS_ID', 'VOUCHER_LMS_HEIGHT', 'LMS_STATE_DIR']

export function lmsSetting(name, env = process.env) {
  if (!LMS_SETTINGS.includes(name)) throw new Error(`no LMS setting named ${name}`)
  const v = env[`PASS_${name}`]
  return v === undefined || String(v).trim() === '' ? undefined : String(v).trim()
}

export const nameInForce = (name, env = process.env) =>
  env[`PASS_${name}`] === undefined && env[`X402_${name}`] !== undefined ? `X402_${name}` : `PASS_${name}`
const said = new Set()

export const verifyReader = (url) => /(^|\.)zeamprism\./.test(new URL(url).hostname) ? [new URL('/verify', url).toString()] : []

export function setting(name, env = process.env, say = (m) => console.error(TAG, m)) {
  if (!SETTINGS.includes(name)) throw new Error(`no setting named ${name}`)
  const now = env[`PASS_${name}`]
  const old = env[`X402_${name}`]
  if (now === undefined) return old
  if (old !== undefined && old !== now && !said.has(name)) {
    said.add(name)
    say(`PASS_${name} and X402_${name} are both set and differ: using PASS_${name}`)
  }
  return now
}

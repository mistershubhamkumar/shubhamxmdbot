const readline = require('readline')
const config = require('../config')
const { loadBaileys } = require('./baileys')
const {
  getCreds,
  setCreds,
  getKeys,
  setKeys,
  delKeys,
  deleteCreds,
  deleteKeys,
} = require('./db/session')

const SESSION_SEPARATOR = ';_;'
const NUMBER_ENV = 'PAIR_NUMBER'
const NUMBER_ATTEMPTS = 3
const SOCKET_WAIT_MS = 5 * 60 * 1000
const QUERY_TIMEOUT_MS = 15000
const HANDSHAKE_WAIT_MS = 2500
const MAX_SOCKET_ATTEMPTS = 5
const SOCKET_RETRY_MS = 2000
const AFTER_CONNECT_MS = 2000
// Keep in sync with the browser passed to makeWASocket in lib/client.js.
const DEVICE_BROWSER = ['Android', 'Android_Phone', '13.0']

const print = (line = '') => process.stdout.write(`${line}\n`)

class PairingError extends Error {
  constructor(message, { retryNumber = false } = {}) {
    super(message)
    this.name = 'PairingError'
    this.retryNumber = retryNumber
  }
}

const silentLogger = {
  level: 'silent',
  child: () => silentLogger,
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
}

const sessionIds = () =>
  (config.SESSION_ID || '').split(SESSION_SEPARATOR).map((_, index) => String(index))

const numbersFromEnv = () =>
  (process.env[NUMBER_ENV] || '')
    .split(SESSION_SEPARATOR)
    .map((value) => value.replace(/\D/g, ''))

const wantsRepair = () => {
  const flag = (name) => String(process.env[name] || '').toLowerCase() === 'true'
  return flag('PAIR_NEW') || flag('REPAIR') || String(config.FORCE_LOGOUT || '').toLowerCase() === 'true'
}

const formatPairCode = (rawCode) => {
  const code = String(rawCode || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase()
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code
}

const createPrompter = () => {
  let rl
  let closed = false

  const getInterface = () => {
    if (!rl) {
      rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: false,
      })
      rl.once('close', () => {
        closed = true
      })
    }
    return rl
  }

  return {
    ask(question) {
      if (closed) return Promise.resolve('')
      const iface = getInterface()
      if (closed) return Promise.resolve('')
      return new Promise((resolve) => {
        let done = false
        const finish = (answer) => {
          if (done) return
          done = true
          iface.off('close', onClose)
          resolve(String(answer || '').trim())
        }
        const onClose = () => finish('')
        iface.once('close', onClose)
        iface.question(question, finish)
      })
    },
    close() {
      try {
        rl?.close()
      } catch {}
    },
  }
}

const askForNumber = async (prompter, index, total) => {
  print()
  print('============================================================')
  print(' SHUBHAM X MD - WHATSAPP PAIR LOGIN')
  if (total > 1) print(` Session: #${index}`)
  print('------------------------------------------------------------')
  print(' Enter your WhatsApp number with country code.')
  print(' Example: 919876543210 (digits only, no + or spaces)')
  print('============================================================')

  while (true) {
    const answer = await prompter.ask('WhatsApp number: ')
    print()
    const number = answer.replace(/\D/g, '')
    if (!number) return ''
    if (number.length >= 7 && number.length <= 15) return number
    print(' That is not a complete WhatsApp number.')
    print(' Include the country code, e.g. 919876543210.')
    print()
  }
}

const printPairCode = ({ number, code, attempt }) => {
  print()
  print('============================================================')
  if (attempt > 1) print(' NEW PAIR CODE (the previous code expired)')
  print(` PAIR CODE: ${code}`)
  print(` Number   : ${number}`)
  print('------------------------------------------------------------')
  print(' 1. Open WhatsApp on your phone')
  print(' 2. Go to Linked devices > Link a device')
  print(' 3. Choose "Link with phone number"')
  print(' 4. Enter the code shown above')
  print('============================================================')
  print()
}

const createKeyStore = (sessionId, { WAProto }) => {
  const memory = new Map()
  const pending = new Set()

  const track = (work) => {
    const write = work().catch((error) => print(`[Pairing] Could not save key: ${error.message}`))
    pending.add(write)
    write.finally(() => pending.delete(write))
    return write
  }

  return {
    pending,
    async get(type, ids) {
      const result = {}
      for (const id of ids) {
        const cacheKey = type + id
        let value = memory.get(cacheKey)
        if (value === undefined) {
          try {
            value = await getKeys(type, id, sessionId)
          } catch (error) {
            print(`[Pairing] Could not read key: ${error.message}`)
          }
          if (value !== undefined && value !== null) memory.set(cacheKey, value)
        }
        if (value === undefined || value === null) continue
        if (type === 'app-state-sync-key') {
          try {
            value = WAProto.Message.AppStateSyncKeyData.fromObject(value)
          } catch {}
        }
        result[id] = value
      }
      return result
    },
    async set(data) {
      const writes = []
      for (const type of Object.keys(data)) {
        for (const id of Object.keys(data[type])) {
          const value = data[type][id]
          const cacheKey = type + id
          if (value) {
            memory.set(cacheKey, value)
            writes.push(track(() => setKeys(type, id, value, sessionId)))
          } else {
            memory.delete(cacheKey)
            writes.push(track(() => delKeys(type, id, sessionId)))
          }
        }
      }
      await Promise.all(writes)
    },
  }
}

async function pairSession(sessionId, phoneNumber) {
  const {
    makeWASocket,
    initAuthCreds,
    DisconnectReason,
    delay,
    makeCacheableSignalKeyStore,
    WAProto,
  } = await loadBaileys()

  await deleteCreds(sessionId).catch(() => {})
  await deleteKeys(sessionId).catch(() => {})

  const creds = initAuthCreds()
  const keyStore = createKeyStore(sessionId, { WAProto })
  const credsWrites = new Set()

  const isPaired = () => Boolean(creds.me?.id || creds.account)

  const saveCreds = (nextCreds) => {
    const write = setCreds(nextCreds, sessionId).catch((error) =>
      print(`[Pairing] Could not save session: ${error.message}`),
    )
    credsWrites.add(write)
    write.finally(() => credsWrites.delete(write))
    return write
  }

  const flushWrites = async () => {
    while (keyStore.pending.size || credsWrites.size) {
      await Promise.allSettled([...keyStore.pending, ...credsWrites])
    }
  }

  const openSocket = () => {
    const sock = makeWASocket({
      logger: silentLogger,
      auth: {
        creds,
        keys: makeCacheableSignalKeyStore(keyStore, silentLogger),
      },
      printQRInTerminal: false,
      browser: DEVICE_BROWSER,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      defaultQueryTimeoutMs: QUERY_TIMEOUT_MS,
    })
    sock.ev.on('creds.update', () => saveCreds(sock.authState.creds))
    return sock
  }

  const closeSocket = (sock) => {
    try {
      sock.end(undefined)
    } catch {}
  }

  const runSocket = (sock, onCode) =>
    new Promise((resolve) => {
      let settled = false
      let qrSeen = false
      let markHandshakeDone
      const handshake = new Promise((done) => {
        markHandshakeDone = done
      })
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => finish({ type: 'timeout' }), SOCKET_WAIT_MS)

      sock.ev.on('connection.update', (update) => {
        if (update.qr) {
          if (!qrSeen) {
            qrSeen = true
            markHandshakeDone()
          }
        } else if (update.connection === 'open') {
          finish({ type: 'open' })
        } else if (update.connection === 'close') {
          const error = update.lastDisconnect?.error
          finish({
            type: 'close',
            statusCode: error?.output?.statusCode ?? error?.statusCode,
            message: error?.message || '',
          })
        }
      })

      ;(async () => {
        try {
          await sock.waitForSocketOpen()
          if (!qrSeen) await Promise.race([handshake, delay(HANDSHAKE_WAIT_MS)])
          await delay(200)
          if (isPaired()) return
          const code = await sock.requestPairingCode(phoneNumber)
          onCode(formatPairCode(code))
        } catch (error) {
          finish({
            type: 'request-error',
            statusCode: error?.output?.statusCode ?? error?.statusCode,
            message: error?.message || String(error),
          })
        }
      })()
    })

  let timeouts = 0

  for (let attempt = 1; attempt <= MAX_SOCKET_ATTEMPTS; attempt++) {
    let sock
    try {
      sock = openSocket()
    } catch (error) {
      print(`[Pairing] Could not open WhatsApp connection: ${error.message}`)
      await delay(SOCKET_RETRY_MS)
      continue
    }

    const result = await runSocket(sock, (code) =>
      printPairCode({ number: phoneNumber, code, attempt: Math.min(attempt, 2) }),
    )

    if (result.type === 'open') {
      await saveCreds(sock.authState.creds)
      await delay(AFTER_CONNECT_MS)
      await flushWrites()
      await saveCreds(sock.authState.creds)
      closeSocket(sock)
      await delay(1000)
      const linkedNumber = creds.me?.id
        ? creds.me.id.split(':')[0].split('@')[0]
        : phoneNumber
      return { number: linkedNumber }
    }

    closeSocket(sock)
    await flushWrites()

    if (result.type === 'request-error') {
      if (result.statusCode === 400) {
        throw new PairingError(
          `WhatsApp rejected the number ${phoneNumber}. Check the country code and try again.`,
          { retryNumber: true },
        )
      }
      if (result.statusCode === 429) {
        throw new PairingError(
          'WhatsApp rate-limited the pair request. Wait a few minutes, then restart the bot.',
        )
      }
      if (result.statusCode === 401 || result.statusCode === 403) {
        throw new PairingError(`WhatsApp refused the pair request: ${result.message}`)
      }
      if (result.statusCode === 408) {
        timeouts++
        if (timeouts >= 2) {
          throw new PairingError(
            `WhatsApp did not respond for ${phoneNumber}. Check the number and country code, then try again.`,
            { retryNumber: true },
          )
        }
        print('[Pairing] WhatsApp did not respond in time. Retrying...')
        await delay(SOCKET_RETRY_MS)
        continue
      }
      if (attempt === MAX_SOCKET_ATTEMPTS) {
        throw new PairingError(`Could not request a pair code: ${result.message}`)
      }
      print(`[Pairing] Connection problem (${result.message}). Retrying...`)
      await delay(SOCKET_RETRY_MS)
      continue
    }

    if (result.type === 'close') {
      if (result.statusCode === DisconnectReason.loggedOut) {
        throw new PairingError('WhatsApp closed the pairing as logged out. Restart the bot and try again.')
      }
      if (isPaired()) {
        print('[Pairing] Code accepted. Finishing login...')
        await delay(SOCKET_RETRY_MS)
        continue
      }
    }

    if (attempt === MAX_SOCKET_ATTEMPTS) break
    print('[Pairing] Connection closed before pairing finished. Sending a new pair code...')
    await delay(SOCKET_RETRY_MS)
  }

  if (!isPaired()) {
    await deleteCreds(sessionId).catch(() => {})
    await deleteKeys(sessionId).catch(() => {})
  }
  throw new PairingError('Pairing did not finish in time. Restart the bot and try again.')
}

async function pairSessions(logger) {
  const logInfo = (message) => logger?.info?.(`[Pairing] ${message}`)
  const logError = (message) => logger?.warn?.(`[Pairing] ${message}`)

  try {
    await config.DATABASE.sync()
  } catch (error) {
    logError(`Could not prepare database: ${error.message}`)
    return { paired: [], skipped: [], failed: [] }
  }

  const repair = wantsRepair()
  if (repair && String(process.env.FORCE_LOGOUT || config.FORCE_LOGOUT || '').toLowerCase() === 'true') {
    process.env.FORCE_LOGOUT = 'false'
    config.FORCE_LOGOUT = 'false'
  }

  const ids = sessionIds()
  const envNumbers = numbersFromEnv()
  const summary = { paired: [], skipped: [], failed: [] }
  const prompter = createPrompter()

  try {
    for (let index = 0; index < ids.length; index++) {
      const sessionId = ids[index]
      const saved = await getCreds(sessionId).catch(() => null)

      if (saved && !repair) {
        summary.skipped.push(sessionId)
        continue
      }

      const envNumber = envNumbers[index] || ''
      let number = envNumber
      const interactive = !number
      let status = 'skipped'
      let message = ''

      for (let tryNo = 1; tryNo <= (interactive ? NUMBER_ATTEMPTS : 1); tryNo++) {
        if (!number) {
          number = await askForNumber(prompter, index, ids.length)
          if (!number) break
          print(`Using WhatsApp number: ${number}`)
        }

        try {
          if (saved) print(`[Pairing] Replacing saved session ${sessionId} (PAIR_NEW)...`)
          print('[Pairing] Requesting a pair code from WhatsApp...')
          const result = await pairSession(sessionId, number)
          print()
          print(`[Pairing] Session ${sessionId} linked as +${result.number}`)
          print('[Pairing] Starting the bot...')
          print()
          summary.paired.push({ sessionId, number: result.number })
          status = 'paired'
          break
        } catch (error) {
          message = error.message || String(error)
          const canRetryNumber = error instanceof PairingError && error.retryNumber && interactive && tryNo < NUMBER_ATTEMPTS
          if (canRetryNumber) {
            print(`[Pairing] ${message}`)
            number = ''
            continue
          }
          logError(`Session ${sessionId}: ${message}`)
          print(`[Pairing] ${message}`)
          status = 'failed'
          break
        }
      }

      if (status === 'skipped') {
        summary.skipped.push(sessionId)
        print()
        print('[Pairing] No WhatsApp number entered - skipping pair code login.')
        print("[Pairing] Set PAIR_NUMBER=919876543210 in your panel's variables and restart to pair non-interactively.")
      } else if (status === 'failed') {
        summary.failed.push({ sessionId, error: message })
      }
    }
  } finally {
    prompter.close()
  }

  if (summary.paired.length) {
    logInfo(`Paired session(s): ${summary.paired.map((item) => `${item.sessionId} (+${item.number})`).join(', ')}`)
  }
  return summary
}

module.exports = { pairSessions, pairSession }

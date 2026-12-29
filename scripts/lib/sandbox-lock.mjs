// One sandbox setup or start at a time per folder. The lock is an OS object, not a file: the system frees it however
// its process dies (closed window, kill, power cut), so it can never be left behind.
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'

/** A named pipe on Windows, an abstract socket on Linux. Slash and case differences give the same name. */
export function lockName(root, platform = process.platform) {
  const path = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const name = `mc-sandbox-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`
  return platform === 'win32' ? `\\\\.\\pipe\\${name}` : `\0${name}`
}

/** Held until this process ends. It does not keep the process running by itself. */
export function takeLock(root) {
  return new Promise((done, fail) => {
    const server = createServer((socket) => socket.destroy())
    server.once('error', (err) => fail(new Error(err.code === 'EADDRINUSE'
      ? 'A sandbox setup or start is already running for this folder, in another PowerShell window. Find that window: finish the setup there, ' +
        'or press Ctrl+C to stop the app, or close the window. Then run this again. Nothing was done.'
      : `The sandbox lock could not be taken (${err.code}). Nothing was done.`)))
    server.listen(lockName(root), () => done(server.unref()))
  })
}

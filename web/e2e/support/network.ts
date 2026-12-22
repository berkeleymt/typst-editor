/** One browser's connection to everything, as a proxy that can stop passing data. */
import { once } from 'node:events'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'
import { Transform } from 'node:stream'

export class Network {
  private readonly pairs = new Set<[Socket, Socket]>()
  private silent = false
  private speed: { bytesPerMs: number; delayMs: number } | null = null
  /** When what the browser is being sent has all gone through, at that speed. */
  private busyUntil = 0
  private readonly server = createServer((browser) => this.accept(browser))

  /** Starts it and returns its address, for the browser's `proxy` option. */
  async start(): Promise<string> {
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    return `socks5://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  /** Nothing gets through in either direction, and nobody is told: no socket closes. */
  goSilent() {
    this.silent = true
    for (const pair of this.pairs) pair.forEach((socket) => socket.pause())
  }

  /** Lets traffic through again, starting with what was held up. */
  recover() {
    this.silent = false
    for (const pair of this.pairs) pair.forEach((socket) => socket.resume())
  }

  /** Makes new and open connections share this much download speed, with this much delay before anything arrives. */
  slowDown({ megabitsPerSecond, delayMs }: { megabitsPerSecond: number; delayMs: number }) {
    this.speed = { bytesPerMs: megabitsPerSecond * 125, delayMs }
  }

  stop() {
    this.server.close()
    for (const pair of this.pairs) pair.forEach((socket) => socket.destroy())
  }

  private delayed() {
    const delay = () => this.speed?.delayMs ?? 0
    return new Transform({
      // Takes the next chunk right away: many can be on their way at once.
      transform(chunk: Buffer, _, done) {
        const delayMs = delay()
        if (delayMs) setTimeout(() => this.push(chunk), delayMs)
        else this.push(chunk)
        done()
      },
      flush: (done) => void setTimeout(done, delay()),
    })
  }

  private atSpeed() {
    return new Transform({
      transform: (chunk: Buffer, _, done) => {
        if (!this.speed) return done(null, chunk)
        const now = performance.now()
        this.busyUntil = Math.max(now, this.busyUntil) + chunk.length / this.speed.bytesPerMs
        const sent = this.busyUntil
        setTimeout(() => done(null, chunk), sent - now)
      },
    })
  }

  /** The two steps of SOCKS5 that browsers use: no password, then an address to connect to. */
  private accept(browser: Socket) {
    browser.on('error', () => {})
    browser.once('data', () => {
      browser.write(Buffer.from([5, 0]))
      browser.once('data', (request: Buffer) => {
        // [5, 1, 0, 3, length, name…, port (2 bytes)]; everything the tests reach is on this machine.
        const upstream = connect(request.readUInt16BE(request.length - 2), 'localhost')
        const pair: [Socket, Socket] = [browser, upstream]
        this.pairs.add(pair)
        browser.pipe(this.delayed()).pipe(upstream)
        upstream.pipe(this.atSpeed()).pipe(browser)
        browser.on('close', () => {
          this.pairs.delete(pair)
          upstream.destroy()
        })
        // Not when it closes: the last of what it sent can still be on its way to the browser, which `pipe` ends after that.
        upstream.on('error', () => browser.destroy())
        browser.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        if (this.silent) pair.forEach((socket) => socket.pause())
      })
    })
  }
}

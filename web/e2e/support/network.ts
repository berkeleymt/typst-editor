/** One browser's connection to everything, as a proxy that can stop passing data. */
import { once } from 'node:events'
import { type AddressInfo, connect, createServer, type Socket } from 'node:net'

export class Network {
  private readonly pairs = new Set<[Socket, Socket]>()
  private silent = false
  /** How long everything takes in each direction, in milliseconds. */
  delay = 0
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

  stop() {
    this.server.close()
    for (const pair of this.pairs) pair.forEach((socket) => socket.destroy())
  }

  private pass(from: Socket, to: Socket) {
    const later = (run: () => void) => (this.delay ? setTimeout(run, this.delay) : run())
    from.on('data', (data) => later(() => to.writable && to.write(data)))
    from.on('end', () => later(() => to.end()))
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
        this.pass(browser, upstream)
        this.pass(upstream, browser)
        for (const socket of pair) {
          socket.on('error', () => {})
          socket.on('close', () => {
            this.pairs.delete(pair)
            pair.forEach((s) => s.destroy())
          })
        }
        browser.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        if (this.silent) pair.forEach((socket) => socket.pause())
      })
    })
  }
}

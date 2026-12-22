/**
 * Holds up loading the compilers in the workers while someone uses quick open:
 * on a machine with few cores it slows the results down.
 */
const PAUSE_MS = 500

// Every tab hears it, which is fine: they share the machine too.
const channel = new BroadcastChannel('typst-editor:typing')
let last = -Infinity
channel.onmessage = () => {
  last = performance.now()
}

/** Tells the workers that someone just typed in quick open, or is about to. */
export const announceTyping = () => channel.postMessage(null)

/** Resolves once nobody has typed for a moment. */
export async function quiet() {
  // A message that came in while the worker was busy is only handled after this.
  let wait = 0
  do {
    await new Promise((resolve) => setTimeout(resolve, wait))
    wait = last + PAUSE_MS - performance.now()
  } while (wait > 0)
}

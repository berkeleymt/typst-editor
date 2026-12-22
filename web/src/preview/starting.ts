let started = Promise.resolve()

/** Notes that a preview is starting; call what it returns once it has. */
export function previewStarting() {
  let done = () => {}
  started = new Promise((resolve) => (done = resolve))
  return done
}

/** Resolves once no preview is starting. */
export const previewStarted = () => started

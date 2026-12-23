/** The last part of a path: the file's own name. */
export const nameOf = (path: string) => path.split('/').at(-1)!

/** The folder a path is in, empty at the top. */
export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

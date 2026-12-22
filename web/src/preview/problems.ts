import type { Diagnostic, DiagnosticPlace } from './protocol'

/** An error or warning, as the workspace shows it. */
export type Problem = {
  severity: 'error' | 'warning'
  message: string
  /** Where in the workspace it can be fixed, if that is known. */
  place?: DiagnosticPlace
  /** Where it was found, to read. */
  where?: string
}

export function toProblem({ severity, message, trace, ...found }: Diagnostic): Problem {
  const at = { ...found, message }
  return {
    severity,
    message,
    // A package's files can't be opened here; the line that uses it can.
    place: [at, ...trace].find((place) => !place.package),
    where: `${found.package ? `${found.package}: ` : ''}${found.path}:${found.line}`,
  }
}

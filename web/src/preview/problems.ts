import type { Diagnostic, DiagnosticPlace } from './protocol'

/** An error or warning, as the workspace shows it. */
export type Problem = {
  severity: 'error' | 'warning'
  message: string
  /** Where in the workspace it can be fixed, if that is known. */
  place?: DiagnosticPlace
  /** Where it was found, to read. */
  where?: string
  /** The places that led to it, innermost first, to read. */
  trace?: string[]
}

const placeName = ({ package: from, path, line }: DiagnosticPlace) => `${from ? `${from}: ` : ''}${path}:${line}`

export function toProblem({ severity, message, trace, ...found }: Diagnostic): Problem {
  const at = { ...found, message }
  return {
    severity,
    message,
    // A package's files can't be opened here; the line that uses it can.
    place: [at, ...trace].find((place) => !place.package),
    where: placeName(at),
    trace: trace.map(placeName),
  }
}

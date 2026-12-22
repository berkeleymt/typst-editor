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

/** What to underline in one file. */
export const marksIn = (problems: Problem[], file: string | undefined) =>
  problems.flatMap(({ severity, message, place }) => (place && place.path === file ? [{ ...place, severity, message }] : []))

export const filesWithErrors = (problems: Problem[]) =>
  new Set(problems.flatMap(({ severity, place }) => (severity === 'error' && place ? [place.path] : [])))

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

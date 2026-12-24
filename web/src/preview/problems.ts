import type { FileMark } from '@/lib/marks'
import type { Diagnostic, DiagnosticPlace } from './protocol'

/** An error or warning, as the workspace shows it. */
export type Problem = {
  severity: 'error' | 'warning'
  message: string
  /** Where in the workspace it can be fixed, if that is known. */
  place?: DiagnosticPlace
  /** Where it was found. */
  where?: DiagnosticPlace
  /** The places that led to it, innermost first. */
  trace?: DiagnosticPlace[]
}

/** What to underline, and in which file. */
export const marksOf = (problems: Problem[]): FileMark[] => problems.flatMap(({ severity, message, place }) => (place ? [{ ...place, severity, message }] : []))

export const filesWithErrors = (problems: Problem[]) =>
  new Set(problems.flatMap(({ severity, place }) => (severity === 'error' && place ? [place.path] : [])))

export function toProblem({ severity, message, trace, ...found }: Diagnostic): Problem {
  const at = { ...found, message }
  return {
    severity,
    message,
    // A package's files can't be opened here; the line that uses it can.
    place: [at, ...trace].find((place) => !place.package),
    where: at,
    trace,
  }
}

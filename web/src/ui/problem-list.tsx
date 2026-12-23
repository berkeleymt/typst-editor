import * as stylex from '@stylexjs/stylex'
import { Button, Link } from 'react-aria-components'

import { CircleAlert, TriangleAlert } from './icons'
import { follow } from './link'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const styles = stylex.create({
  problem: { display: 'flex', gap: 8, width: '100%', paddingBlock: 6, paddingInline: 8, borderRadius: radius.control, textAlign: 'start', color: color.ink, cursor: 'default' },
  hovered: { backgroundColor: color.hover },
  bad: { color: color.bad },
  warn: { color: color.warn },
  words: { display: 'flex', flexDirection: 'column', overflowWrap: 'anywhere' },
  where: { color: color.ink3, fontSize: text.small },
})

type Place = { path: string; line: number; package?: string }

export type ListedProblem = {
  severity: 'error' | 'warning'
  message: string
  /** Where it was found. */
  where?: Place
  /** The places that led to it, innermost first. */
  trace?: Place[]
  /** Where choosing it goes, if anywhere. */
  place?: object
}

function PlaceName({ place, file, starts }: { place: Place; file?: string; starts?: boolean }) {
  if (!place.package && place.path === file) return `${starts ? 'Line' : 'line'} ${place.line}`
  return <span {...stylex.props(shared.inlineCode)}>{`${place.package ? `${place.package}: ` : ''}${place.path}:${place.line}`}</span>
}

type Props<P> = {
  label: string
  problems: P[]
  /** The open file, whose places need only their line. */
  file?: string
  onOpen: (problem: P) => void
  /** The address of a problem's `place`. */
  hrefOf?: (problem: P) => string | undefined
}

/** Errors and warnings with where they are. Those with a `place` can be chosen. */
export function ProblemList<P extends ListedProblem>({ label, problems, file, onOpen, hrefOf }: Props<P>) {
  return (
    <ul role="list" aria-label={label}>
      {problems.map((problem, i) => {
        const Icon = problem.severity === 'error' ? CircleAlert : TriangleAlert
        const href = problem.place && hrefOf?.(problem)
        const look = (s: { isHovered: boolean; isFocusVisible: boolean }) => cls(styles.problem, s.isHovered && styles.hovered, s.isFocusVisible && shared.focusInset)
        const content = (
          <>
            <span {...stylex.props(shared.firstLine, problem.severity === 'error' ? styles.bad : styles.warn)}>
              <Icon size={15} />
            </span>
            <span {...stylex.props(shared.grow, styles.words)}>
              <span>{problem.message}</span>
              {problem.where && (
                <span {...stylex.props(styles.where)}>
                  <PlaceName starts place={problem.where} file={file} />
                </span>
              )}
              {problem.trace?.map((place, j) => (
                <span key={j} {...stylex.props(styles.where)}>
                  from <PlaceName place={place} file={file} />
                </span>
              ))}
            </span>
          </>
        )
        return (
          <li key={i}>
            {href ? (
              <Link href={href} onClickCapture={follow(() => onOpen(problem))} className={look}>
                {content}
              </Link>
            ) : (
              <Button isDisabled={!problem.place} onPress={() => onOpen(problem)} className={look}>
                {content}
              </Button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

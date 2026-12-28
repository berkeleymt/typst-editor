import * as stylex from '@stylexjs/stylex'
import { Focusable } from 'react-aria-components'

import { type Person, personColor } from './person'
import { color, radius, text } from './tokens.stylex'
import { Tooltip } from './tooltip'

const styles = stylex.create({
  avatar: (size: number, tint: string) => ({
    width: size,
    height: size,
    color: tint,
    backgroundColor: `color-mix(in oklab, ${tint} 20%, ${color.panel})`,
  }),
  base: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    overflow: 'hidden',
    borderRadius: radius.full,
    fontWeight: 600,
    userSelect: 'none',
  },
  letters: { width: '100%', height: '100%', fill: 'currentColor' },
  count: (size: number) => ({ width: size, height: size, color: color.ink2, backgroundColor: color.pressed }),
  overlapping: { display: 'flex', flexShrink: 0 },
  // The next circle covers this one's edge but not its letters. The gap is cut out, so any row color shows through.
  covered: (size: number) => ({
    display: 'grid',
    marginRight: -size / 9,
    maskImage: `radial-gradient(circle at ${(size * 25) / 18}px 50%, transparent ${size / 2 + 0.75}px, #000 ${size / 2 + 1.25}px)`,
  }),
  top: { display: 'grid' },
  image: { width: '100%', height: '100%', objectFit: 'cover' },
  stack: { display: 'flex', alignItems: 'center', gap: 5 },
  slot: { display: 'grid', borderRadius: radius.full, padding: 1.5 },
  ring: (tint: string) => ({ boxShadow: `0 0 0 1.5px ${tint}` }),
  ringed: { display: 'grid', borderRadius: radius.full },
  more: { minWidth: 23, height: 23, placeItems: 'center', fontSize: text.micro, fontWeight: 500, color: color.ink2 },
})

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase())
    .join('')

const LETTER_SIZE = 42
/** The height of IBM Plex Sans's capitals, as a share of the font size. */
const CAP_HEIGHT = 0.698

/** Centered by the height of the capitals. As HTML text, browsers round small letters up to a pixel off. */
function Letters({ children }: { children: string }) {
  return (
    <svg aria-hidden viewBox="0 0 100 100" {...stylex.props(styles.letters)}>
      <text x={50} y={50 + (LETTER_SIZE * CAP_HEIGHT) / 2} fontSize={LETTER_SIZE} textAnchor="middle">
        {children}
      </text>
    </svg>
  )
}

export function Avatar({ person, size = 20 }: { person: Person; size?: number }) {
  return (
    <span role="img" aria-label={person.name} {...stylex.props(styles.base, styles.avatar(size, personColor(person.id)))}>
      {person.avatar_url ? <img src={person.avatar_url} alt="" {...stylex.props(styles.image)} /> : <Letters>{initials(person.name)}</Letters>}
    </span>
  )
}

/** Overlapping avatars. With more than `max` people, the last circle counts those not shown. */
export function AvatarStack({ people, size, max = 3 }: { people: Person[]; size: number; max?: number }) {
  const shown = people.length > max ? people.slice(0, max - 1) : people
  const rest = people.slice(shown.length)
  return (
    <span {...stylex.props(styles.overlapping)}>
      {shown.map((person, i) => (
        <span key={person.id} {...stylex.props(i < shown.length - 1 || rest.length > 0 ? styles.covered(size) : styles.top)}>
          <Avatar person={person} size={size} />
        </span>
      ))}
      {rest.length > 0 && (
        <span role="img" aria-label={`${rest.length} more: ${rest.map((p) => p.name).join(', ')}`} {...stylex.props(styles.base, styles.count(size))}>
          <Letters>{`+${rest.length}`}</Letters>
        </span>
      )}
    </span>
  )
}

/** Who is here, each ringed in their cursor's color. */
export function People({ people, max = 4 }: { people: Person[]; max?: number }) {
  const rest = people.slice(max)
  return (
    <div role="group" aria-label="People here" {...stylex.props(styles.stack)}>
      {people.slice(0, max).map((person) => (
        <Tooltip key={person.id} label={person.name}>
          <Focusable>
            <span role="img" aria-label={person.name} {...stylex.props(styles.slot)}>
              <span {...stylex.props(styles.ringed, styles.ring(personColor(person.id)))}>
                <Avatar person={person} size={20} />
              </span>
            </span>
          </Focusable>
        </Tooltip>
      ))}
      {rest.length > 0 && (
        <Tooltip label={rest.map((p) => p.name).join(', ')}>
          <Focusable>
            <span role="img" aria-label={`${rest.length} more`} {...stylex.props(styles.slot, styles.more)}>
              +{rest.length}
            </span>
          </Focusable>
        </Tooltip>
      )}
    </div>
  )
}

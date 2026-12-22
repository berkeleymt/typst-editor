import * as stylex from '@stylexjs/stylex'
import { Focusable } from 'react-aria-components'

import { type Person, personColor } from './person'
import { color, radius, text } from './tokens.stylex'
import { Tooltip } from './tooltip'

const styles = stylex.create({
  avatar: (size: number, tint: string) => ({
    width: size,
    height: size,
    fontSize: size * 0.42,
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
    lineHeight: 1,
    userSelect: 'none',
  },
  // Centers the letters themselves; fonts leave uneven room above and below them.
  initials: { textBox: 'trim-both cap alphabetic' },
  image: { width: '100%', height: '100%', objectFit: 'cover' },
  stack: { display: 'flex', alignItems: 'center', gap: 5, marginLeft: 4, marginRight: 8 },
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

export function Avatar({ person, size = 20 }: { person: Person; size?: number }) {
  return (
    <span role="img" aria-label={person.name} {...stylex.props(styles.base, styles.avatar(size, personColor(person.id)))}>
      {person.avatarUrl ? <img src={person.avatarUrl} alt="" {...stylex.props(styles.image)} /> : <span {...stylex.props(styles.initials)}>{initials(person.name)}</span>}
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

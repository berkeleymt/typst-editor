import type { ChangeKind } from '../ui/file-tree'
import type { Person } from '../ui/person'

/** Stands in for a sign-in photo. */
const photo = (backdrop: string, skin: string, shirt: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="${backdrop}" d="M0 0h64v64H0z"/><circle cx="32" cy="26" r="12" fill="${skin}"/><ellipse cx="32" cy="62" rx="22" ry="20" fill="${shirt}"/></svg>`)}`

export const people: Person[] = [
  { id: 'a1', name: 'Mina Park' },
  { id: 'b2', name: 'Theo Alvarez', avatar_url: photo('#9cc3d5', '#c68e6a', '#27485c') },
  { id: 'j9', name: 'Priya Nair', avatar_url: photo('#e3b778', '#8a5638', '#6b2f4a') },
  { id: 'd4', name: 'Jonah Weiss' },
  { id: 'e5', name: 'Sofia Lind' },
  { id: 'f6', name: 'Kai Tanaka' },
]
export const [mina, theo, priya, jonah] = people

const arrival = `#import "../lib/style.typ": callout, schedule

= Arrival day <arrival>

Doors open at *8:15 am*. Teams check in at the front desk, pick up
their folders, and wait in the main hall until the opening talk.

#callout[
  Volunteers arrive by 7:30. Park on the north side; the south lot is
  kept clear for buses.
]

== Schedule

#schedule(
  ("7:30", "Volunteers arrive", "North entrance"),
  ("8:15", "Doors open", "Front desk"),
  ("9:00", "Opening talk", "Main hall"),
  ("9:30", "First session", "Assigned rooms"),
)

== Rooms and seating

Each room seats 32 people at 16 tables. For $n$ teams of 6 we need
$ r = ceil((6 n) / 32) $
rooms, so 80 teams fill 15 of them. // Two more are kept spare.

== Who to call

- Front desk: ask for the shift lead
- Lost and found: see @closing
- Anything else: post in the volunteers channel
`

export const texts: Record<string, string> = {
  'handbook/arrival.typ': arrival,
  'handbook/closing.typ': '= Closing <closing>\n\nStack the chairs, wipe the boards, and bring every folder back to the front desk.\n',
  'handbook/check-in.typ': '= Check-in\n\nGreet each team by name and hand over one folder per person.\n',
  'lib/style.typ':
    '#let accent = rgb("#1f4e8c")\n\n#let callout(body) = block(\n  fill: accent.lighten(90%),\n  inset: 10pt,\n  radius: 4pt,\n  width: 100%,\n  body,\n)\n\n#let schedule(..rows) = table(\n  columns: (auto, 1fr, 1fr),\n  stroke: none,\n  ..rows.pos().flatten(),\n)\n',
  'main.typ':
    '#set page(margin: 1in)\n#set text(font: "New Computer Modern", size: 11pt)\n\n#align(center)[\n  #text(20pt)[*Volunteer handbook*]\n]\n\n#outline()\n\n#include "handbook/check-in.typ"\n#include "handbook/arrival.typ"\n#include "handbook/closing.typ"\n',
  'README.md': 'The volunteer handbook.\n',
}

export const files = [...Object.keys(texts), 'images/map.png', 'images/logo.svg', 'letters/welcome.typ', 'letters/thanks.typ']

export const changes = new Map<string, ChangeKind>([
  ['handbook/arrival.typ', 'modified'],
  ['handbook/check-in.typ', 'added'],
  ['letters/thanks.typ', 'deleted'],
  ['letters/welcome.typ', 'renamed'],
])
export const mineText = arrival
export const olderText = arrival
  .replace('8:15 am', '8:30 am')
  .replace('"8:15"', '"8:30"')
  .replace('  ("7:30", "Volunteers arrive", "North entrance"),\n', '')
  .replace('- Lost and found: see @closing\n', '')

import type { ChangeKind } from '../ui/file-tree'
import type { Version } from '../ui/history'
import type { Person } from '../ui/person'

export const people: Person[] = [
  { id: 'a1', name: 'Mina Park' },
  { id: 'b2', name: 'Theo Alvarez' },
  { id: 'j9', name: 'Priya Nair' },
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

export const versions: Version[] = [
  {
    id: 'c1',
    summary: 'Resolved a conflict',
    author: theo,
    when: '20 minutes ago',
    sides: [
      { id: 'c1-ours', by: 'You and Theo' },
      { id: 'c1-main', by: 'Jonah' },
    ],
  },
  { id: 's1', summary: 'Text Theo replaced', author: theo, when: '40 minutes ago', saved: 'restore' },
  { id: '1', summary: 'Open the doors earlier', author: mina, when: '2 hours ago' },
  { id: 's2', summary: 'Text Priya discarded', author: priya, when: 'yesterday', saved: 'discard' },
  { id: '2', summary: 'Add the seating formula', author: theo, when: 'yesterday' },
  { id: '3', summary: 'List who to call', author: priya, when: '3 days ago' },
  { id: '4', summary: 'Split the handbook into chapters', author: jonah, when: 'last week' },
]

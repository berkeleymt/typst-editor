import * as stylex from '@stylexjs/stylex'
import { useState } from 'react'

import { File, FileText, Folder, GitCommitHorizontal, History, Image, Search, Settings, Users } from '../ui/icons'
import { Button } from '../ui/button'
import { color, font, motion, radius, syntax, text } from '../ui/tokens.stylex'
import { Panel, Row, Section } from './frame'

const styles = stylex.create({
  layers: { display: 'flex', padding: 20, gap: 20, borderRadius: radius.panel, borderWidth: 1, borderColor: color.line, backgroundColor: color.window },
  layer: { flexGrow: 1, flexBasis: 0, height: 130, padding: 12, borderRadius: radius.panel },
  panel: { backgroundColor: color.panel, boxShadow: `inset 0 0 0 1px ${color.line}` },
  card: { backgroundColor: color.card, boxShadow: `inset 0 0 0 1px ${color.lineStrong}` },
  float: { backgroundColor: color.float, boxShadow: `0 0 0 1px ${color.lineStrong}` },
  light: { colorScheme: 'light', color: color.ink },
  dark: { colorScheme: 'dark', color: color.ink },
  swatches: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 12 },
  swatch: { display: 'flex', flexDirection: 'column', gap: 6 },
  chip: { height: 44, borderRadius: radius.control, boxShadow: `inset 0 0 0 1px ${color.line}` },
  fill: (value: string) => ({ backgroundColor: value }),
  muted: { color: color.ink3 },
  small: { fontSize: text.small },
  type: { display: 'flex', alignItems: 'baseline', gap: 24, paddingBlock: 8 },
  typeName: { width: 100, flexShrink: 0, color: color.ink3, fontSize: text.small },
  size: (fontSize: string, fontWeight: number) => ({ fontSize, fontWeight }),
  tight: { letterSpacing: '-0.02em', lineHeight: '28px' },
  code: { fontFamily: font.code },
  inline: { fontFamily: font.inline },
  icons: { display: 'flex', gap: 20, color: color.ink2 },
  shape: { display: 'grid', placeItems: 'center', width: 96, height: 64, backgroundColor: color.card, color: color.ink2, fontSize: text.small, boxShadow: `inset 0 0 0 1px ${color.lineStrong}` },
  round: (borderRadius: string) => ({ borderRadius }),
  track: { height: 40, padding: 8, flexGrow: 1, borderRadius: radius.control, backgroundColor: color.pressed },
  dot: { width: 24, height: 24, borderRadius: radius.control, backgroundColor: color.accent, transitionProperty: 'translate', transitionDuration: motion.move, transitionTimingFunction: motion.ease },
  there: { translate: '260px 0' },
})

const colors: [string, string][] = [
  ['Text', color.ink],
  ['Secondary text', color.ink2],
  ['Quiet text', color.ink3],
  ['Accent', color.accent],
  ['Selected', color.accentSoft],
  ['Added, saved', color.ok],
  ['Edited', color.changed],
  ['Edited, in a diff', color.diffEdited],
  ['Added, in a diff', color.diffAdded],
  ['Deleted, in a diff', color.diffDeleted],
  ['Warning', color.warn],
  ['Error, deleted', color.bad],
]
const code: [string, string][] = [
  ['Keyword', syntax.keyword],
  ['Function', syntax.function],
  ['String', syntax.string],
  ['Number', syntax.number],
  ['Math', syntax.math],
  ['Comment', syntax.comment],
]

function Swatches({ list }: { list: [string, string][] }) {
  return (
    <div {...stylex.props(styles.swatches)}>
      {list.map(([name, value]) => (
        <div key={name} {...stylex.props(styles.swatch)}>
          <div {...stylex.props(styles.chip, styles.fill(value))} />
          <span {...stylex.props(styles.small)}>{name}</span>
        </div>
      ))}
    </div>
  )
}

function Layers({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <div {...stylex.props(styles.layers, styles[theme])}>
      <div {...stylex.props(styles.layer)}>Window</div>
      <div {...stylex.props(styles.layer, styles.panel)}>Panel</div>
      <div {...stylex.props(styles.layer, styles.card)}>Control</div>
      <div {...stylex.props(styles.layer, styles.float)}>Floating</div>
    </div>
  )
}

export function Foundations() {
  const [there, setThere] = useState(false)
  return (
    <>
      <Section title="Layers" note="Grays that step forward: the window, panels on it, controls, then menus and dialogs.">
        <Layers theme="light" />
        <Layers theme="dark" />
      </Section>
      <Section title="Color" note="One accent, Berkeley blue. Green, amber and red only ever mean a state.">
        <Swatches list={colors} />
      </Section>
      <Section title="Code colors">
        <Swatches list={code} />
      </Section>
      <Section title="Type" note="One font for the interface, one for source, and a narrower one for code inside text.">
        <div>
          {(
            [
              ['Page title', text.display, 600],
              ['Heading', text.heading, 600],
              ['Body', text.body, 400],
              ['Label', text.small, 500],
              ['Badge', text.micro, 500],
            ] as const
          ).map(([name, size, weight]) => (
            <div key={name} {...stylex.props(styles.type)}>
              <span {...stylex.props(styles.typeName)}>{name}</span>
              <span {...stylex.props(styles.size(size, weight), name === 'Page title' && styles.tight)}>Volunteer handbook, spring 2027</span>
            </div>
          ))}
          <div {...stylex.props(styles.type)}>
            <span {...stylex.props(styles.typeName)}>Source</span>
            <span {...stylex.props(styles.code)}>#set page(margin: 1in) -&gt; != &gt;= 0O 1lI</span>
            <span>
              Code inside text: <span {...stylex.props(styles.inline)}>handbook/arrival.typ</span> at <span {...stylex.props(styles.inline)}>4f1c09e</span>
            </span>
          </div>
        </div>
      </Section>
      <Section title="Icons" note="From Zed, 16px beside text and 14px inside small controls.">
        <div {...stylex.props(styles.icons)}>
          {[Folder, FileText, File, Image, Search, History, GitCommitHorizontal, Users, Settings].map((Icon, i) => (
            <Icon key={i} size={16} />
          ))}
        </div>
      </Section>
      <Section title="Corners" note="Rounder as things get larger and float higher.">
        <Row>
          {(
            [
              ['Inner 4', radius.inner],
              ['Control 6', radius.control],
              ['Panel 8', radius.panel],
              ['Menu 10', radius.float],
              ['Dialog 12', radius.dialog],
            ] as const
          ).map(([name, value]) => (
            <div key={name} {...stylex.props(styles.shape, styles.round(value))}>
              {name}
            </div>
          ))}
        </Row>
      </Section>
      <Section title="Motion" note="170 ms for things that move, 90 ms for color. Off when the system asks for less motion.">
        <Row>
          <Button onPress={() => setThere(!there)}>Move it</Button>
          <Panel width={340}>
            <div {...stylex.props(styles.track)}>
              <div {...stylex.props(styles.dot, there && styles.there)} />
            </div>
          </Panel>
        </Row>
      </Section>
    </>
  )
}

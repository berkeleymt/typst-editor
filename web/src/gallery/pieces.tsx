import * as stylex from '@stylexjs/stylex'
import { useState } from 'react'

import type { Command } from '../lib/commands'
import { useResource } from '../lib/use-resource'
import { Button } from '../ui/button'
import { Segmented, Switch } from '../ui/choice'
import { CodeEditor } from '../ui/code-editor'
import { Diff } from '../ui/diff'
import { FileTabs } from '../ui/file-tabs'
import { FileTree } from '../ui/file-tree'
import { VersionList } from '../ui/history'
import { Palette } from '../ui/palette'
import { Pane, ResizeHandle } from '../ui/pane'
import { Problems, StatusBar, StatusItem, StatusSpace, type Sync, SyncStatus, VimMode } from '../ui/status-bar'
import { toast } from '../ui/toast'
import { changes, files, mineText, olderText, people, priya, theo, versions } from './data'
import { Panel, Row, Section } from './frame'
import { sampleDoc } from './sample-doc'

const styles = stylex.create({
  tree: { height: 400, display: 'flex' },
  editor: { height: 380 },
  switch: { width: 120 },
  tall: { height: 420 },
})

const commands: Command[] = [
  { id: 'commit', title: 'Commit to main', shortcut: 'mod+s', run: () => toast({ tone: 'ok', title: 'Committed to main' }) },
  { id: 'history', title: 'Show history of this file', run: () => {} },
  { id: 'pdf', title: 'Export PDF', run: () => toast({ tone: 'ok', title: 'Exported handbook.pdf' }) },
  { id: 'vim', title: 'Turn vim keys on', run: () => {} },
]

export function Pieces() {
  const [width, setWidth] = useState(240)
  const [file, setFile] = useState('handbook/arrival.typ')
  const [list, setList] = useState(files)
  const [folders, setFolders] = useState<string[]>([])
  const [tabs, setTabs] = useState(['handbook/arrival.typ', 'lib/style.typ', 'main.typ', 'letters/welcome.typ'])
  const [tab, setTab] = useState<string | undefined>('handbook/arrival.typ')
  const [vim, setVim] = useState(true)
  const [mode, setMode] = useState('normal')
  const [palette, setPalette] = useState<'files' | 'commands' | null>(null)
  const [sync, setSync] = useState<Sync>('saved')
  const [layout, setLayout] = useState<'unified' | 'split'>('unified')
  const [version, setVersion] = useState('1')
  const doc = useResource(
    () => sampleDoc(mineText, { person: theo, after: 'pick up' }),
    (doc) => doc.dispose(),
    [],
  )

  return (
    <>
      <Section title="File tree" note="Right-click for actions. Drag the edge to resize.">
        <Panel>
          <div {...stylex.props(styles.tree)}>
            <Pane width={width}>
              <FileTree
                title="Files"
                files={list}
                selected={file}
                changes={changes}
                errors={new Set(['handbook/arrival.typ'])}
                people={new Map([['handbook/closing.typ', [priya]], ['handbook/arrival.typ', people.slice(0, 2)]])}
                canEdit
                onSelect={setFile}
                onCreate={(path) => setList([...list, path])}
                onRename={(from, to) => setList(list.map((p) => (p === from ? to : p)))}
                onDuplicate={(path) => setList([...list, path.replace(/(\.[^./]*)?$/, '-copy$1')])}
                onDownload={() => {}}
                onHistory={() => {}}
                onCreateFolder={(path) => setFolders([...folders, path])}
                emptyFolders={folders}
                onDelete={(path) => setList(list.filter((p) => p !== path))}
                onUpload={(dir, added) => setList([...list, ...added.map((f) => (dir ? `${dir}/${f.name}` : f.name))])}
              />
            </Pane>
            <ResizeHandle label="Resize files" side="left" width={width} min={160} max={480} onResize={setWidth} />
          </div>
        </Panel>
      </Section>

      <Section title="Open files" note="A dot marks changes that aren't committed. Point at a tab to close it.">
        <Panel>
          <FileTabs
            paths={tabs}
            selected={tab}
            changed={new Set(changes.keys())}
            onSelect={setTab}
            onClose={(path) => {
              const left = tabs.filter((p) => p !== path)
              setTabs(left)
              if (path === tab) setTab(left[0])
            }}
          />
        </Panel>
      </Section>

      <Section title="Editor and status bar" note="A real editor on sample text, with someone else's cursor in it.">
        <Row>
          <div {...stylex.props(styles.switch)}>
            <Switch isSelected={vim} onChange={setVim}>
              Vim keys
            </Switch>
          </div>
          <Segmented
            label="Connection"
            value={sync}
            onChange={setSync}
            options={[
              { value: 'saved', label: 'Saved' },
              { value: 'saving', label: 'Saving' },
              { value: 'offline', label: 'Offline' },
              { value: 'signed-out', label: 'Signed out' },
            ]}
          />
        </Row>
        <Panel>
          <div {...stylex.props(styles.editor)}>
            {doc && <CodeEditor text={doc.text} awareness={doc.awareness} vimKeys={vim} autoFocus={false} onVimMode={setMode} />}
          </div>
          <StatusBar>
            {vim && <VimMode mode={mode} />}
            <SyncStatus state={sync} />
            <StatusSpace />
            <Problems
              problems={[
                { severity: 'error', message: 'expected expression', where: { path: 'handbook/arrival.typ', line: 12 }, place: {} },
                { severity: 'warning', message: 'unknown font family: garamond', where: { path: 'main.typ', line: 3 }, place: {} },
              ]}
              onOpen={() => {}}
            />
            <StatusItem>Line 1, column 1</StatusItem>
          </StatusBar>
        </Panel>
      </Section>

      <Section title="Palette" note="One box for files and commands. Typing > switches to commands.">
        <Row>
          <Button onPress={() => setPalette('files')}>Go to a file</Button>
          <Button onPress={() => setPalette('commands')}>Run a command</Button>
        </Row>
        <Palette mode={palette} files={list} commands={commands} onOpenFile={setFile} onCreateFile={(path) => setList([...list, path])} onClose={() => setPalette(null)} />
      </Section>

      <Section title="Changes" note="Changed words stand out inside changed lines. Unchanged parts fold.">
        <Row>
          <Segmented
            label="Layout"
            value={layout}
            onChange={setLayout}
            options={[
              { value: 'unified', label: 'One column' },
              { value: 'split', label: 'Side by side' },
            ]}
          />
        </Row>
        <Panel>
          <div {...stylex.props(styles.tall)}>
            <Diff before={olderText} after={mineText} layout={layout} />
          </div>
        </Panel>
      </Section>

      <Section title="Versions" note="The arrow keys move through them.">
        <Panel>
          <VersionList versions={versions} selected={version} onSelect={setVersion} />
        </Panel>
      </Section>
    </>
  )
}

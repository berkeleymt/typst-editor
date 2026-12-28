import type { Extension } from '@codemirror/state'
import * as stylex from '@stylexjs/stylex'
import { useMemo, useState } from 'react'

import type { Command } from '../lib/commands'
import type { BufferFile } from '../lib/diff-buffer'
import { movedPath } from '../lib/tree'
import { useResource } from '../lib/use-resource'
import { Button } from '../ui/button'
import { Segmented, Switch } from '../ui/choice'
import { Diff } from '../ui/diff'
import { DiffBuffer } from '../ui/diff-buffer'
import { FileTabs } from '../ui/file-tabs'
import { FileTree } from '../ui/file-tree'
import { Palette } from '../ui/palette'
import { Pane, ResizeHandle } from '../ui/pane'
import { personColor } from '../ui/person'
import { Problems, StatusBar, StatusItem, StatusSpace, SyncProblem, VimMode } from '../ui/status-bar'
import { toast } from '../ui/toast'
import { changes, files, mineText, olderText, people, priya, theo } from './data'
import { Panel, Row, Section } from './frame'
import { sampleDoc } from './sample-doc'

const styles = stylex.create({
  tree: { height: 400, display: 'flex' },
  editor: { height: 380 },
  switch: { width: 120 },
  tall: { height: 420 },
})

const you = { name: priya.name, color: personColor(priya.id), colorLight: personColor(priya.id) }
const noLanguage: Extension = []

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
  const [sync, setSync] = useState<'connected' | 'offline' | 'signed-out' | 'updated'>('connected')
  const doc = useResource(
    () => sampleDoc(mineText, { person: theo, after: 'pick up' }),
    (doc) => doc.dispose(),
    [],
  )
  const sample = useMemo(
    (): BufferFile[] => (doc ? [{ path: 'handbook/arrival.typ', kind: 'same', canEdit: true, now: { id: { document: 'sample' }, text: doc.text, awareness: doc.awareness, excerpts: 'all' } }] : []),
    [doc],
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
                people={new Map([['handbook/closing.typ', [priya]], ['handbook/arrival.typ', people.slice(0, 2)], ['letters/welcome.typ', people.slice(0, 3)], ['letters/thanks.typ', people]])}
                canEdit
                onSelect={setFile}
                onCreate={(path) => setList([...list, path])}
                onRename={async (from, to) => {
                  setList(list.map((p) => movedPath(p, from, to)))
                  setFolders(folders.map((p) => movedPath(p, from, to)))
                  setFile(movedPath(file, from, to))
                  return true
                }}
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

      <Section title="Open files" note="A name's color says how the file changed since the last commit. Point at a tab to close it.">
        <Panel>
          <FileTabs
            tabs={tabs.map((id) => ({ id, name: id.split('/').at(-1)!, change: changes.get(id) }))}
            selected={tab}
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
              { value: 'connected', label: 'Connected' },
              { value: 'offline', label: 'Offline' },
              { value: 'signed-out', label: 'Signed out' },
              { value: 'updated', label: 'Updated' },
            ]}
          />
        </Row>
        <Panel>
          <div {...stylex.props(styles.editor)}>
            {doc && <DiffBuffer isOneFile label="Sample text" files={sample} user={you} language={noLanguage} vimKeys={vim} onEdit={() => {}} onVimMode={setMode} />}
          </div>
          <StatusBar>
            {vim && <VimMode mode={mode} />}
            {sync !== 'connected' && <SyncProblem state={sync} />}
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
        <Panel>
          <div {...stylex.props(styles.tall)}>
            <Diff before={olderText} after={mineText} />
          </div>
        </Panel>
      </Section>
    </>
  )
}

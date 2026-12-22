import * as stylex from '@stylexjs/stylex'
import { useState } from 'react'

import { Bold, Copy, Download, FilePlus, FolderOpen, GitCommitHorizontal, History, Italic, MoreHorizontal, Pencil, Plus, Settings, Trash2 } from '../ui/icons'
import { Avatar, People } from '../ui/avatar'
import { Button, IconButton, IconToggle } from '../ui/button'
import { Checkbox, Segmented, Switch } from '../ui/choice'
import { ConfirmDialog, Dialog } from '../ui/dialog'
import { Badge, Banner, EmptyState, Skeleton, Spinner } from '../ui/feedback'
import { SearchField, TextField } from '../ui/field'
import { Kbd } from '../ui/kbd'
import { Menu, type MenuEntry, useContextMenu } from '../ui/menu'
import { Popover } from '../ui/popover'
import { Select } from '../ui/select'
import { Tabs } from '../ui/tabs'
import { toast } from '../ui/toast'
import { color, radius } from '../ui/tokens.stylex'
import { people } from './data'
import { Panel, Row, Section } from './frame'

const styles = stylex.create({
  fields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 20, alignItems: 'start' },
  stack: { display: 'flex', flexDirection: 'column', gap: 12 },
  settings: { width: 280 },
  target: { display: 'grid', placeItems: 'center', height: 80, borderRadius: radius.panel, borderWidth: 1, borderStyle: 'dashed', borderColor: color.lineStrong, color: color.ink3 },
  pad: { padding: 16 },
  strong: { fontWeight: 550, marginBottom: 8 },
})

const fileMenu: MenuEntry[] = [
  { label: 'Rename', icon: <Pencil size={14} />, keys: 'F2' },
  { label: 'Duplicate', icon: <Copy size={14} /> },
  { label: 'Show history', icon: <History size={14} />, keys: 'mod+shift+h' },
  { label: 'Open as preview', icon: <FolderOpen size={14} />, disabled: true },
  'separator',
  { label: 'Delete', icon: <Trash2 size={14} />, danger: true },
]

export function Basics() {
  const [bold, setBold] = useState(true)
  const [italic, setItalic] = useState(false)
  const [pending, setPending] = useState(false)
  const [search, setSearch] = useState('handbook')
  const [role, setRole] = useState('edit')
  const [view, setView] = useState<'write' | 'split' | 'preview'>('split')
  const [vim, setVim] = useState(true)
  const [dialog, setDialog] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const context = useContextMenu('File')

  return (
    <>
      <Section title="Buttons" note="One primary per view. Ghost buttons fill toolbars.">
        <Row>
          <Button variant="primary">
            <GitCommitHorizontal size={14} />
            Commit
          </Button>
          <Button>Restore version</Button>
          <Button variant="ghost">
            <History size={14} />
            History
          </Button>
          <Button variant="danger">Delete file</Button>
          <Button isDisabled>Disabled</Button>
        </Row>
        <Row>
          <Button size="sm">Small</Button>
          <Button>Medium</Button>
          <Button size="lg" variant="primary">
            Sign in with Discord
          </Button>
          <Button
            variant="primary"
            isPending={pending}
            onPress={() => {
              setPending(true)
              window.setTimeout(() => setPending(false), 1800)
            }}
          >
            Click to load
          </Button>
        </Row>
        <Row>
          <IconButton label="New file" keys="mod+n">
            <FilePlus size={16} />
          </IconButton>
          <IconButton label="Export PDF">
            <Download size={16} />
          </IconButton>
          <IconButton label="Settings" isDisabled>
            <Settings size={16} />
          </IconButton>
          <IconToggle label="Bold" keys="mod+b" isSelected={bold} onChange={setBold}>
            <Bold size={16} />
          </IconToggle>
          <IconToggle label="Italic" keys="mod+i" isSelected={italic} onChange={setItalic}>
            <Italic size={16} />
          </IconToggle>
        </Row>
      </Section>

      <Section title="Fields">
        <div {...stylex.props(styles.fields)}>
          <TextField label="Name" placeholder="Handbook" hint="Shown in the workspace list." />
          <TextField label="Repository" code defaultValue="berkeleymt/hanbook" error="No repository has this name." />
          <Select
            label="Staff can"
            value={role}
            onChange={setRole}
            options={[
              { value: 'view', label: 'View' },
              { value: 'edit', label: 'Edit' },
              { value: 'admin', label: 'Manage' },
            ]}
          />
          <TextField label="Commit message" multiline defaultValue={'Update the arrival schedule\n\nDoors now open at 8:15.'} />
          <SearchField aria-label="Search files" placeholder="Search files" value={search} onChange={setSearch} />
          <TextField label="Workspace address" isDisabled defaultValue="handbook" />
        </div>
      </Section>

      <Section title="Choices">
        <Row top>
          <div {...stylex.props(styles.stack, styles.settings)}>
            <Switch isSelected={vim} onChange={setVim}>
              Vim keys
            </Switch>
            <Switch defaultSelected={false}>Relative line numbers</Switch>
            <Switch isDisabled>Spell check</Switch>
          </div>
        </Row>
        <Row>
          <Checkbox defaultSelected>main.typ</Checkbox>
          <Checkbox>lib/style.typ</Checkbox>
          <Checkbox isIndeterminate>All files</Checkbox>
        </Row>
        <Segmented
          label="View"
          value={view}
          onChange={setView}
          options={[
            { value: 'write', label: 'Write' },
            { value: 'split', label: 'Split' },
            { value: 'preview', label: 'Preview' },
          ]}
        />
      </Section>

      <Section title="Menus and popovers" note="Arrow keys and typing the first letters work in all of them.">
        <Row>
          <Menu label="File" entries={fileMenu}>
            <Button>
              Open menu
              <MoreHorizontal size={14} />
            </Button>
          </Menu>
          <Popover
            label="Editor settings"
            align="start"
            content={
              <div {...stylex.props(styles.stack)}>
                <Switch isSelected={vim} onChange={setVim}>
                  Vim keys
                </Switch>
                <Switch defaultSelected>Wrap long lines</Switch>
              </div>
            }
          >
            <Button>Open popover</Button>
          </Popover>
        </Row>
        <div {...stylex.props(styles.target)} onContextMenu={(e) => context.show(e, fileMenu)}>
          Right-click here
        </div>
        {context.menu}
      </Section>

      <Section title="Dialogs" note="A plain dialog for forms, and a confirmation only for what can't be undone.">
        <Row>
          <Button onPress={() => setDialog(true)}>New workspace</Button>
          <Button onPress={() => setConfirm(true)}>Discard session</Button>
        </Row>
        <Dialog
          isOpen={dialog}
          onOpenChange={setDialog}
          title="New workspace"
          description="A workspace is one git repository. Its files stay in git."
          footer={
            <>
              <Button onPress={() => setDialog(false)}>Cancel</Button>
              <Button variant="primary" onPress={() => setDialog(false)}>
                Add workspace
              </Button>
            </>
          }
        >
          <div {...stylex.props(styles.stack)}>
            <TextField label="Repository" placeholder="berkeleymt/handbook" code autoFocus />
            <TextField label="Name" placeholder="Handbook" />
          </div>
        </Dialog>
        <ConfirmDialog
          isOpen={confirm}
          onOpenChange={setConfirm}
          title="Discard this session?"
          description="3 changed files go back to what is on main. This can't be undone."
          confirm="Discard session"
          onConfirm={() => toast({ tone: 'ok', title: 'Session discarded' })}
        />
      </Section>

      <Section title="Messages">
        <Row>
          <Button onPress={() => toast({ tone: 'ok', title: 'Committed to main', detail: '3 files, as 4f1c09e' })}>Show success</Button>
          <Button
            onPress={() =>
              toast({ tone: 'bad', title: "Couldn't export the PDF", detail: 'The server took too long to answer.', action: { label: 'Try again', run: () => {} } })
            }
          >
            Show failure
          </Button>
        </Row>
        <Panel>
          <Banner tone="warn" action={<Button size="sm">Resolve</Button>}>
            handbook/arrival.typ was also changed on main. Settle it before committing.
          </Banner>
          <Banner tone="bad">Couldn't rename the file: that name is taken.</Banner>
          <Banner tone="accent">You can view this workspace but not edit it.</Banner>
        </Panel>
      </Section>

      <Section title="Badges and people">
        <Row>
          <Badge>Draft</Badge>
          <Badge tone="accent">3</Badge>
          <Badge tone="ok">Added</Badge>
          <Badge tone="accent">Changed</Badge>
          <Badge tone="bad">Deleted</Badge>
          <Kbd keys="mod+shift+p" />
        </Row>
        <Row>
          {people.slice(0, 5).map((p) => (
            <Avatar key={p.id} person={p} size={28} />
          ))}
          <People people={people} />
        </Row>
      </Section>

      <Section title="Tabs">
        <Panel height={130}>
          <Tabs
            label="Workspace"
            tabs={[
              { id: 'sessions', label: 'Sessions', content: <div {...stylex.props(styles.pad)}>Two sessions are open.</div> },
              { id: 'files', label: 'Files', content: <div {...stylex.props(styles.pad)}>24 files on main.</div> },
              { id: 'access', label: 'Access', content: <div {...stylex.props(styles.pad)}>All staff can edit.</div> },
            ]}
          />
        </Panel>
      </Section>

      <Section title="Loading and empty">
        <Row top>
          <Panel width={300} height={190}>
            <div {...stylex.props(styles.pad, styles.stack)}>
              <Spinner />
              <Skeleton width="70%" />
              <Skeleton width="45%" />
              <Skeleton width="60%" />
            </div>
          </Panel>
          <Panel width={380} height={190}>
            <EmptyState
              icon={<FilePlus size={20} />}
              title="No sessions yet"
              action={
                <Button variant="primary">
                  <Plus size={14} />
                  New session
                </Button>
              }
            >
              A session is where you edit. Its changes reach main when you commit.
            </EmptyState>
          </Panel>
        </Row>
      </Section>
    </>
  )
}

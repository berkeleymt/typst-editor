import * as stylex from '@stylexjs/stylex'

import { commitUrl, fileUrlAt } from '@/lib/api'
import type { Mark } from '@/ui/code-editor'
import { EmptyState, Spinner } from '@/ui/feedback'
import { color } from '@/ui/tokens.stylex'
import { CommittedSource, ImageView, isImage } from '@/workspace/source'
import { Entry } from './entry'
import { Note } from './notes'
import type { WorkspaceHistory } from './use-history'

const styles = stylex.create({
  center: { display: 'grid', placeItems: 'center', height: '100%', color: color.ink3 },
})

type Props = {
  slug: string
  history: WorkspaceHistory
  /** How the text of an old file is shown. */
  editor: { marks: Mark[]; vimKeys: boolean; relativeNumbers: boolean }
  /** Opens the file as it is now for editing, or the workspace when not given. */
  onEdit: (path?: string) => void
}

/** The chosen entry in the editor's place: what it changed, or one of the files as it was. */
export function HistoryPane({ slug, history, editor, onEdit }: Props) {
  const { entry, old, version } = history
  if (!entry) {
    return (
      <div {...stylex.props(styles.center)}>
        {history.isLoadingEntry ? (
          <div role="status" aria-label="Loading">
            <Spinner />
          </div>
        ) : (
          history.entries.length > 0 && <EmptyState title="This version isn't in the list">Choose another one, or show everything.</EmptyState>
        )}
      </div>
    )
  }

  function oldFile(commit: string, path: string) {
    if (history.versionError) return <Note>Couldn't load this version: {history.versionError.message}</Note>
    if (version?.commit === commit && !history.paths.includes(path)) return <Note>{path} isn't in this version.</Note>
    if (isImage(path)) return <ImageView src={fileUrlAt(commitUrl(slug, commit), path)} path={path} />
    return (
      <CommittedSource key={path} {...editor} autoFocus={false} workspace={slug} commit={commit} path={path} readOnly="This is an old version, so it can't be changed" goTo={history.goTo} />
    )
  }

  return (
    <Entry
      key={entry.id}
      slug={slug}
      entry={entry}
      isAbout={history.isAbout}
      oldFile={old && entry.kind === 'commit' ? oldFile(entry.id, old) : undefined}
      onShowFile={(path) => history.onFilter({ path })}
      onRestored={() => history.select(entry.id)}
      onBrowse={history.browse}
      onShowChanges={history.showChanges}
      onEdit={onEdit}
    />
  )
}

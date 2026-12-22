import * as stylex from '@stylexjs/stylex'

import { Loading, Note } from '@/history/notes'
import type { SessionView } from '@/lib/api'
import { Button } from '@/ui/button'
import { Diff } from '@/ui/diff'
import { shared } from '@/ui/styles'
import { color } from '@/ui/tokens.stylex'
import { LineCounts } from './line-counts'
import { useFileChange } from './use-file-change'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  header: { display: 'flex', alignItems: 'center', gap: 10, height: 44, flexShrink: 0, paddingInline: 14, borderBottomWidth: 1, borderColor: color.line },
  edit: { marginInlineStart: 'auto', flexShrink: 0 },
  body: { flexGrow: 1, minHeight: 0, overflow: 'auto' },
})

type Props = {
  slug: string
  session: SessionView
  path: string
  /** Opens the file for editing; missing if it was deleted. */
  onEdit?: () => void
}

/** What isn't committed in one file, in the editor's place. */
export function ChangePane({ slug, session, path, onEdit }: Props) {
  const { change, before, after, counts, isBinary, error } = useFileChange(slug, session, path)

  function body() {
    if (!change) return <Note>{session.settled.includes(path) ? 'Nothing changes in this file. The commit records how its conflict was settled.' : 'Nothing in this file is waiting to be committed.'}</Note>
    if (isBinary) return <Note>This isn't a text file, so its changes can't be shown here.</Note>
    if (error) return <Note>Couldn't load this file: {error.message}</Note>
    if (before === undefined || after === undefined) return <Loading />
    if (before === after) return <Note>{change.from ? 'Moved without other changes.' : 'This file is empty.'}</Note>
    return <Diff before={before} after={after} />
  }

  return (
    <section aria-label={`Changes in ${path}`} {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.header)}>
        <span {...stylex.props(shared.truncate)}>{change?.from ? `${change.from} → ${path}` : path}</span>
        {counts && <LineCounts {...counts} />}
        {onEdit && (
          <span {...stylex.props(styles.edit)}>
            <Button size="sm" onPress={onEdit}>
              Edit file
            </Button>
          </span>
        )}
      </div>
      <div {...stylex.props(styles.body)}>{body()}</div>
    </section>
  )
}

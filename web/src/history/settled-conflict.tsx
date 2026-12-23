import { useQuery } from '@tanstack/react-query'
import * as stylex from '@stylexjs/stylex'
import { useMemo } from 'react'

import type { ResolvedConflict } from '@/lib/generated/ResolvedConflict'
import { type Content, contentQuery } from '@/lib/history'
import { imageOf } from '@/lib/images'
import { Button } from '@/ui/button'
import { Diff, PlainText } from '@/ui/diff'
import { ImageDiff } from '@/ui/image-diff'
import { shared } from '@/ui/styles'
import { color } from '@/ui/tokens.stylex'
import { Loading, Note } from './notes'
import type { Target } from './restore'

const styles = stylex.create({
  sides: { display: 'grid', gridTemplateColumns: '1fr 1fr', borderBottomWidth: 1, borderColor: color.line },
  side: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, height: 38, paddingInlineStart: 16, paddingInlineEnd: 8 },
  divided: { borderLeftWidth: 1, borderColor: color.line },
  who: { fontWeight: 500 },
  where: { color: color.ink3, fontWeight: 400 },
  result: { paddingBlock: 9, paddingInline: 16, fontWeight: 500, borderBlockWidth: 1, borderColor: color.line },
})

type Props = {
  slug: string
  /** The commit that settled it. */
  commit: string
  conflict: ResolvedConflict
  path: string
  onRestore?: (target: Target) => void
  isRestoring: boolean
}

/** Both originals of a settled conflict side by side, and what was committed below. */
export function SettledConflict({ slug, commit, conflict, path, onRestore, isRestoring }: Props) {
  const oursPath = Object.hasOwn(conflict.ours_paths, path) ? conflict.ours_paths[path] : path
  const ours = useQuery(contentQuery(slug, conflict.ours, oursPath))
  const theirsPath = Object.hasOwn(conflict.theirs_paths, path) ? conflict.theirs_paths[path] : path
  const theirs = useQuery(contentQuery(slug, conflict.theirs, theirsPath))
  const result = useQuery(contentQuery(slug, commit, path))
  const oursImage = useMemo(() => imageOf(ours.data, oursPath), [ours.data, oursPath])
  const theirsImage = useMemo(() => imageOf(theirs.data, theirsPath), [theirs.data, theirsPath])
  const resultImage = useMemo(() => imageOf(result.data, path), [result.data, path])
  const error = ours.error ?? theirs.error ?? result.error
  if (error) return <Note>Couldn't load this conflict: {error.message}</Note>
  if (!ours.data || !theirs.data || !result.data) return <Loading />

  const side = (names: string[], where: string, source: string, named: string, content: Content, divided = false) => {
    const who = new Intl.ListFormat('en').format(names) || where
    return (
      <div role="group" aria-label={who} {...stylex.props(styles.side, divided && styles.divided)}>
        <span {...stylex.props(shared.grow, shared.truncate, styles.who)}>
          {who}
          <span {...stylex.props(styles.where)}>
            {names.length > 0 && `, ${where.toLowerCase()}`}
            {content.kind === 'missing' && ', deleted the file'}
          </span>
        </span>
        {onRestore && content.kind !== 'missing' && (
          <Button size="sm" isDisabled={isRestoring} onPress={() => onRestore({ path: named, of: path, commit: source })}>
            Restore this
          </Button>
        )}
      </div>
    )
  }

  const isBinary = ours.data.kind === 'binary' || theirs.data.kind === 'binary'
  return (
    <>
      <div {...stylex.props(styles.sides)}>
        {side(conflict.ours_by, 'In the editor', conflict.ours, oursPath, ours.data)}
        {side(conflict.theirs_by, 'On main', conflict.theirs, theirsPath, theirs.data, true)}
      </div>
      {oursImage || theirsImage ? (
        <ImageDiff path={path} before={oursImage} after={theirsImage} labels={['In the editor', 'On main']} />
      ) : isBinary ? (
        <Note>This isn't a text file, so its versions can't be shown here.</Note>
      ) : (
        <Diff before={textOf(ours.data)} after={textOf(theirs.data)} layout="split" isConflict />
      )}
      <h4 {...stylex.props(styles.result)}>Committed result</h4>
      {resultImage ? (
        <ImageDiff path={path} before={null} after={resultImage} />
      ) : result.data.kind === 'text' ? (
        <PlainText text={result.data.text} />
      ) : (
        <Note>{result.data.kind === 'missing' ? 'The file was deleted.' : "This isn't a text file, so it can't be shown here."}</Note>
      )}
    </>
  )
}

const textOf = (content: Content) => (content.kind === 'text' ? content.text : '')

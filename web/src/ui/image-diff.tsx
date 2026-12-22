import * as stylex from '@stylexjs/stylex'
import { useEffect, useState } from 'react'

import { color, font, radius, text } from './tokens.stylex'

const styles = stylex.create({
  root: { display: 'grid', gap: 16, padding: 16, fontFamily: font.ui },
  pair: { gridTemplateColumns: '1fr 1fr' },
  figure: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8, minWidth: 0 },
  caption: { display: 'flex', flexWrap: 'wrap', columnGap: 8, fontSize: text.small, color: color.ink3 },
  label: { fontWeight: 500, color: color.ink },
  // Checkered, so that what is transparent shows, whatever the image's own colors.
  image: {
    maxWidth: '100%',
    maxHeight: 400,
    borderRadius: radius.inner,
    outlineWidth: 1,
    outlineStyle: 'solid',
    outlineColor: color.line,
    backgroundColor: 'oklch(1 0 0)',
    backgroundImage: 'repeating-conic-gradient(oklch(0.93 0 0) 0 25%, transparent 0 50%)',
    backgroundSize: '16px 16px',
  },
})

const SIZE = new Intl.NumberFormat('en', { maximumSignificantDigits: 3 })
const sizeOf = (bytes: number) => (bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${SIZE.format(bytes / 1000)} KB` : `${SIZE.format(bytes / 1e6)} MB`)

type FigureProps = { image: Blob; alt: string; label?: string }

/** The image as a data URL. A `blob:` one would run an SVG's scripts as this site when it is opened in a tab of its own. */
function useDataUrl(image: Blob) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    const reader = new FileReader()
    reader.onload = () => setUrl(reader.result as string)
    reader.readAsDataURL(image)
    return () => reader.abort()
  }, [image])
  return url
}

function Figure({ image, alt, label }: FigureProps) {
  const src = useDataUrl(image)
  const [drawn, setDrawn] = useState<{ src: string; size: string | null } | null>(null)
  const isBroken = !!src && drawn?.src === src && drawn.size === null
  return (
    <figure {...stylex.props(styles.figure)}>
      <figcaption {...stylex.props(styles.caption)}>
        {label && <span {...stylex.props(styles.label)}>{label}</span>}
        {drawn?.size && <span>{drawn.size}</span>}
        <span>{sizeOf(image.size)}</span>
      </figcaption>
      {isBroken ? (
        <p>This image can't be shown.</p>
      ) : (
        src && (
          <img
            src={src}
            alt={alt}
            onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => setDrawn({ src, size: `${naturalWidth} × ${naturalHeight}` })}
            onError={() => setDrawn({ src, size: null })}
            {...stylex.props(styles.image)}
          />
        )
      )}
    </figure>
  )
}

type Props = {
  path: string
  before: Blob | null
  after: Blob | null
  /** What to call the two; not said when there is only one. */
  labels?: [string, string]
}

/** An image that was added or deleted, or both versions of one side by side. */
export function ImageDiff({ path, before, after, labels = ['Before', 'After'] }: Props) {
  if (!before || !after) {
    const image = before ?? after
    return <div {...stylex.props(styles.root)}>{image && <Figure image={image} alt={path} />}</div>
  }
  return (
    <div {...stylex.props(styles.root, styles.pair)}>
      <Figure image={before} alt={`${path}, ${labels[0].toLowerCase()}`} label={labels[0]} />
      <Figure image={after} alt={`${path}, ${labels[1].toLowerCase()}`} label={labels[1]} />
    </div>
  )
}

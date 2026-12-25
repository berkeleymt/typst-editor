import { useEffect, useState } from 'react'

/** The image as a data URL. A `blob:` one would run an SVG's scripts as this site when it is opened in a tab of its own. */
export function useDataUrl(image: Blob | null) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!image) return
    const reader = new FileReader()
    reader.onload = () => setUrl(reader.result as string)
    reader.readAsDataURL(image)
    return () => reader.abort()
  }, [image])
  return image ? url : null
}

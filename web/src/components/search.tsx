import { useQuery } from '@tanstack/react-query'
import { Search as SearchIcon } from 'lucide-react'
import { useEffect, useState } from 'react'

import { searchQuery } from '@/lib/api'

type Props = { slug: string; session: string; onOpen: (path: string, line: number) => void }

/** Finds text across the session's files. */
export function Search({ slug, session, onOpen }: Props) {
  const [input, setInput] = useState('')
  const [query, setQuery] = useState('')
  // Search once typing pauses, not on every key.
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), 200)
    return () => window.clearTimeout(timer)
  }, [input])
  const { data: hits, isFetching } = useQuery(searchQuery(slug, session, query))

  return (
    <div className="border-b">
      <label className="flex h-9 items-center gap-2 px-3 text-muted-foreground">
        <SearchIcon className="size-3.5 shrink-0" />
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setInput('')}
          placeholder="Search in files"
          aria-label="Search in files"
          className="w-full bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
        />
      </label>
      {query.length > 1 && (
        <ul className="max-h-64 overflow-auto border-t p-1" aria-label="Search results">
          {hits?.length === 0 && !isFetching && <li className="px-2 py-1 text-xs text-muted-foreground">No matches.</li>}
          {hits?.map((hit) => (
            <li key={`${hit.path}:${hit.line}`}>
              <button
                type="button"
                onClick={() => onOpen(hit.path, hit.line)}
                className="block w-full rounded px-2 py-1 text-left hover:bg-accent"
              >
                <span className="block truncate text-xs text-muted-foreground">
                  {hit.path}:{hit.line}
                </span>
                <span className="block truncate font-mono text-xs">{hit.text}</span>
              </button>
            </li>
          ))}
          {hits?.length === 200 && <li className="px-2 py-1 text-xs text-muted-foreground">Showing the first 200 matches.</li>}
        </ul>
      )}
    </div>
  )
}

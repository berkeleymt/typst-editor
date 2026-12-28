import type { LogAuthor } from '@/lib/history'
import type { Person } from '@/ui/person'

export const personOf = (author: LogAuthor): Person => ({ ...author, id: author.id ?? author.name })

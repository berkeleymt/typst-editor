import type { LogAuthor } from '@/lib/history'
import type { Person } from '@/ui/person'

export const personOf = ({ id, name }: LogAuthor): Person => ({ id: id ?? name, name })

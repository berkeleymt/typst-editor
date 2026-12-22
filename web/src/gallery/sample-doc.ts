import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { type Person, personColor } from '../ui/person'

/** A shared document as a session would hold it, with someone else's cursor in it. */
export function sampleDoc(content: string, other?: { person: Person; after: string }) {
  const doc = new Y.Doc()
  const text = doc.getText('content')
  text.insert(0, content)
  const awareness = new Awareness(doc)

  if (other) {
    const theirs = new Y.Doc()
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(doc))
    const them = new Awareness(theirs)
    const at = content.indexOf(other.after) + other.after.length
    const place = Y.createRelativePositionFromTypeIndex(theirs.getText('content'), at)
    const tint = personColor(other.person.id)
    them.setLocalState({
      user: { name: other.person.name, color: tint, colorLight: `color-mix(in oklab, ${tint} 25%, transparent)` },
      cursor: { anchor: place, head: place },
    })
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(them, [theirs.clientID]), 'sample')
    them.destroy()
  }
  return { text, awareness }
}

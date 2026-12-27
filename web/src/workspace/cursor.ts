import { Emitter } from '../lib/emitter'
import type { Place } from '../lib/marks'

/** Where the cursor is, kept out of React state so that moving it redraws only what shows it. */
export class Cursor extends Emitter {
  private place: Place = { line: 1, column: 1 }

  get = () => this.place
  set = (place: Place) => {
    this.place = place
    this.emit()
  }
}

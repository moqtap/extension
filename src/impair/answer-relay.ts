/** Which of the tab's answers the bridge posts to its page. */

import type { TabAnswer } from './messages'

export class AnswerRelay {
  private on = false

  /**
   * A page without a profile hears nothing, unless it was told of one or may
   * be waiting.
   *
   * @param flagged the document may have started with the flag, and so wait for an answer
   */
  needed(answer: TabAnswer, flagged: boolean): boolean {
    const needed = answer.on || this.on || flagged
    this.on = answer.on
    return needed
  }
}

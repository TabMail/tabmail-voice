// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { LocalDateTime } from "../../util/localDateTime.js";
import type { CalendarEvent, EventEditor } from "./calendar.js";
import { ToolArgumentError, type ToolConversation } from "./contract.js";

/**
 * Which occurrences of a repeating event the user means, for `calendar_event_edit` and
 * `calendar_event_delete` alike: what a call covers, the question the user answers before every
 * occurrence is changed or deleted, and what is refused. The iPhone app and the Thunderbird add-on have
 * the same rules (ADR-DESK-060, amendment 2026-12-25).
 */

/** What a call covers: every occurrence (an event that happens once has one), or the one named. */
export type OccurrencesMeant = "all" | "thisOnly";

const doneWord = { change: "changed", delete: "deleted" };

/** Refused for any `recurrence` on an event that repeats, and for a series put on another day. */
export const repeatRuleRefused =
  "TabMail Voice can't make an existing event repeat, change when a series repeats (another day included), or set when it ends. Tell the user: \"I can't change when a series repeats, so nothing was changed. You can do it in your calendar app.\" Nothing was changed. Do NOT do it another way: no single dates one by one, and no new event unless the user asks for it.";

/** The same on an event that doesn't repeat. */
export const makeRepeatRefused =
  "TabMail Voice can't make an existing event repeat. Tell the user: \"I can't make an event repeat, so nothing was changed. You can do it in your calendar app.\" Nothing was changed. Do NOT create another event instead unless the user asks for it.";

/** "Thursday, December 31": the weekday is given because the model gets it wrong on its own. */
function fromOneDateOnRefused(from: Date | null, action: "change" | "delete"): string {
  const day = from === null ? "<the date they named>" : LocalDateTime.dayInWords(from);
  const done = doneWord[action];
  return `TabMail Voice can't change or delete a series from one date on. Tell the user: "I can't ${action} a series from one date on, so nothing was ${done}. You can do it in your calendar app: open the event on ${day}, ${action} it there, and choose to ${action} the later ones too when it asks." Nothing was ${done}. Do NOT do it another way: not every one, no single dates one by one, and no new event unless the user says that they have ended the series themselves.`;
}

function askFirst(action: "change" | "delete"): string {
  return `This event repeats, and TabMail Voice needs the user's answer first, also when they already said all of them. Reply to the user with this question: "Just this one, or all of them, past ones too?", in their language and with a question mark. When they have answered, call again with which_ones 'one' and recurrence_id, or with 'every_one'. Nothing was ${doneWord[action]} yet.`;
}

/** Whether the user has said which occurrences of a series an `action` (a change, or a deletion) is
 * for. One for each tool, so the answer to one action never opens the other. */
export class SeriesQuestion {
  /** The series the model was told to ask about, in each chat window. Kept nowhere else: a chat that
   * is gone means that the user is asked again. */
  private readonly asked = new WeakMap<object, Map<string, Asked>>();

  constructor(
    private readonly editor: EventEditor,
    private readonly action: "change" | "delete",
  ) {}

  /** The occurrences of `event`, read at `occurrence`, that a call means by `whichOnes`
   * (`which_ones`). Throws what the model is told: to ask the user first, or what is refused. */
  async occurrencesMeant(whichOnes: unknown, id: string, event: CalendarEvent, occurrence: Date | null, conversation: ToolConversation): Promise<OccurrencesMeant> {
    if (!event.recurrence && !event.isDetached) return "all";
    if (whichOnes === "from_a_date_on" && !(await this.isFirst(id, event, occurrence))) {
      // The day the calendar shows it on, which is another than its recurrence_id's once it was moved.
      // Read without an occurrence, a series is its first one, which is not the date the user named.
      const from = occurrence !== null || event.isDetached ? event.start : null;
      throw new ToolArgumentError(fromOneDateOnRefused(from, this.action));
    }
    // An occurrence changed on its own has an id of its own, which names it alone.
    if (event.isDetached) {
      if (whichOnes !== "every_one") return "thisOnly";
      throw new ToolArgumentError(`This occurrence was changed on its own, so its event_id names it alone. For every occurrence, call again with the event_id and recurrence_id of one at the series' usual time (calendar_read says which were changed on their own). If there is none, tell the user so, and don't go through them one by one. Nothing was ${doneWord[this.action]}.`);
    }
    if (whichOnes === "one") {
      if (occurrence === null) throw new ToolArgumentError(`which_ones 'one' needs recurrence_id: the occurrence, as calendar_read gives it. Nothing was ${doneWord[this.action]}.`);
      return "thisOnly";
    }
    // From the first occurrence on is every one, which the user is asked about.
    if ((whichOnes === "every_one" || whichOnes === "from_a_date_on") && this.isAnswered(id, conversation)) return "all";
    this.seriesAsked(conversation).set(id, { turns: conversation.turns.length, usedIn: null });
    throw new ToolArgumentError(askFirst(this.action));
  }

  /** A card for this series uses the user's answer up, except in the same request: the user can answer
   * the card aloud ("yes, but at 4"), and the model then calls again. Without an answer there is
   * nothing to use up: a card for one occurrence needs none, and gives none. */
  cardShown(id: string, conversation: ToolConversation): void {
    const asked = this.seriesAsked(conversation).get(id);
    if (asked && this.isAnswered(id, conversation)) asked.usedIn = conversation;
  }

  private async isFirst(id: string, event: CalendarEvent, occurrence: Date | null): Promise<boolean> {
    if (event.isDetached || occurrence === null) return false;
    return (await this.editor.event(id, null)).occurrence?.getTime() === occurrence.getTime();
  }

  /** Whether the chat holds, in this order: the request the model was told to ask in, a question it
   * replied with, and a message of the user, which is this request. */
  private isAnswered(id: string, conversation: ToolConversation): boolean {
    const asked = this.seriesAsked(conversation).get(id);
    if (!asked) return false;
    if (asked.usedIn !== null) return asked.usedIn === conversation;
    return conversation.turns.slice(asked.turns).some((turn) => turn.tool === "answer" && isQuestion(turn.reply));
  }

  private seriesAsked(conversation: ToolConversation): Map<string, Asked> {
    let asked = this.asked.get(conversation.window);
    if (!asked) this.asked.set(conversation.window, (asked = new Map()));
    return asked;
  }
}

interface Asked {
  /** How many turns the chat had when the model was told to ask: its question is in a later one. */
  turns: number;
  /** The request that showed a card with the user's answer. */
  usedIn: ToolConversation | null;
}

/** A question mark: Latin, full-width, Arabic, Armenian or Ethiopic. Greek writes it as a semicolon,
 * so that one counts only in a text with Greek letters. */
function isQuestion(text: string): boolean {
  return /[?\uFF1F\u061F\u055E\u1367]/u.test(text) || (/[;\u037E]/u.test(text) && /\p{Script=Greek}/u.test(text));
}

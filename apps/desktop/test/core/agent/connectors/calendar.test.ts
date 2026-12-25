// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// A zone that is neither UTC nor, likely, this computer's, with no daylight saving: the tools read and
// write every date in the local zone. Set before any date is made (each test file runs in its own
// process).
process.env.TZ = "Asia/Kolkata";

import { beforeEach, describe, expect, test } from "vitest";
import {
  type CalendarEvent,
  CalendarEventCreateTool,
  CalendarEventDeleteTool,
  CalendarEventEditTool,
  CalendarEventReadTool,
  CalendarReadTool,
  calendarConnector,
  type EventCalendar,
  type EventChanges,
  type EventEditor,
  type EventRecurrence,
  type EventScope,
  type EventStore,
  EventStoreError,
  type ReminderItem,
  ReminderCreateTool,
  remindersConnector,
  RemindersReadTool,
} from "../../../../src/core/agent/connectors/calendar.js";
import type { ChatTurn, EventQuestion } from "../../../../src/core/agent/chat.js";
import { ToolArgumentError, type ToolQuestion, type ToolSettings } from "../../../../src/core/agent/connectors/contract.js";
import * as config from "../../../../src/core/config.js";
import { LocalDateTime } from "../../../../src/core/util/localDateTime.js";
import { CancellationError } from "../../../../src/core/util/timeout.js";
import { toolSettings } from "../../../support/stubs.js";

/** Calendar and Reminders as the Answer prompt's tools, against a fake store: what the model asks for
 * in the backend's date forms, what the user is asked to confirm, and what the model reads back
 * (from the Swift `EventKitToolsTests`). */

/** A question's words, as the model reads them when the user answers aloud. */
async function words(question: ToolQuestion | null | Promise<ToolQuestion | null>): Promise<string | null> {
  const asked = await question;
  return asked === null || typeof asked === "string" ? asked : asked.text;
}

/** The card a calendar question draws. */
async function card(question: ToolQuestion | null | Promise<ToolQuestion | null>): Promise<EventQuestion> {
  const asked = await question;
  if (asked === null || typeof asked === "string") throw new Error("The question has no card.");
  return asked.event;
}

/** Calendar and Reminders in memory, recording what the tools asked of them. */
class FakeEventStore implements EventStore {
  storedEvents: CalendarEvent[] = [];
  reminders: ReminderItem[] = [];
  failure: Error | null = null;
  readonly readRanges: [Date, Date][] = [];
  readonly dueBefore: (Date | null)[] = [];
  readonly added: CalendarEvent[] = [];
  readonly addedReminders: ReminderItem[] = [];

  async events(start: Date, end: Date): Promise<CalendarEvent[]> {
    if (this.failure) throw this.failure;
    this.readRanges.push([start, end]);
    return this.storedEvents;
  }

  async addEvent(event: CalendarEvent): Promise<CalendarEvent> {
    if (this.failure) throw this.failure;
    this.added.push(event);
    return { ...event, calendar: "Work" };
  }

  async openReminders(dueBefore: Date | null): Promise<ReminderItem[]> {
    if (this.failure) throw this.failure;
    this.dueBefore.push(dueBefore);
    return this.reminders;
  }

  async addReminder(reminder: ReminderItem): Promise<ReminderItem> {
    if (this.failure) throw this.failure;
    this.addedReminders.push(reminder);
    return { ...reminder, list: "Reminders" };
  }
}

/** A week from today, at 00:00. */
function weekAhead(): Date {
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7);
}

const day = weekAhead();

/** `hour`:`minute` on `day`, `dayOffset` days on. */
function at(hour: number, minute = 0, dayOffset = 0): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + dayOffset, hour, minute);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `date` as the backend's tools write it: `2025-01-15T14:00:00`, or `2025-01-15` for a day. */
function iso(date: Date, time = true): string {
  const dayPart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return time ? `${dayPart}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` : dayPart;
}

const describeDate = (date: Date, time = true) => LocalDateTime.describe(date, time);

function event(title: string, start: Date, end: Date, options: { allDay?: boolean; location?: string } = {}): CalendarEvent {
  return { title, start, end, isAllDay: options.allDay ?? false, calendar: "Work", location: options.location ?? null, notes: null };
}

let store: FakeEventStore;
beforeEach(() => {
  store = new FakeEventStore();
});

describe("dates", () => {
  /** The weekday and the whole month, which the model gets wrong on its own. A fixed day: its words are
   * the same whatever day the test runs on. */
  test("a day in words has its weekday", () => {
    expect(LocalDateTime.dayInWords(new Date(2099, 0, 15))).toBe("Thursday, January 15");
  });

  /** The backend's date forms parse in the local zone, and say whether they name a time. */
  test("the backend's date forms parse in the local zone", () => {
    expect(new Date().getTimezoneOffset()).toBe(-330);
    expect(LocalDateTime.parse(iso(at(12)))).toEqual({ date: at(12), hasTime: true });
    expect(LocalDateTime.parse(iso(at(9, 30)).slice(0, -3))).toEqual({ date: at(9, 30), hasTime: true });
    expect(LocalDateTime.parse(` ${iso(day, false)} `)).toEqual({ date: day, hasTime: false });
  });

  test.each(["friday", "", "2099-13-15", "2099-02-30", "2099-01-15T24:00:00", "2099-01-15T10:60", "2099-01-15T10:00:60", "2099-01-15T14:00:00Z", "15/01/2099", "2099-1-15", "0025-01-15"])(
    "%j is not a date",
    (text) => {
      expect(LocalDateTime.parse(text)).toBeNull();
    },
  );

  /** What the model reads: the weekday, the day, and the time on a 24-hour clock. */
  test("the model reads a date with its weekday", () => {
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at(9, 5).getDay()];
    expect(LocalDateTime.describe(at(9, 5))).toBe(`${weekday} ${iso(day, false)} 09:05`);
    expect(LocalDateTime.describe(at(21, 30), false)).toBe(`${weekday} ${iso(day, false)}`);
  });

  /** What the user reads: the locale's full date, with the time only when asked. */
  test("the user reads a date in their locale", () => {
    expect(LocalDateTime.spoken(at(14))).toBe(at(14).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }));
    expect(LocalDateTime.spoken(at(14), false)).toBe(at(14).toLocaleString(undefined, { dateStyle: "full" }));
  });
});

describe("calendar_read", () => {
  /** The events between the two times, oldest first, each with its time, calendar and place (none when
   * blank); a day for `to_date` reads through the end of it. */
  test("the calendar is read between two times", async () => {
    store.storedEvents = [event("Launch review", at(10), at(11), { location: "Room 4" }), event("Offsite", day, day, { allDay: true, location: "" }), event("Conference", day, at(0, 0, 2), { allDay: true })];
    const tool = new CalendarReadTool(store, () => new Date());

    const result = await tool.run({ from_date: iso(at(8)), to_date: iso(day, false) });

    expect(store.readRanges).toEqual([[at(8), at(0, 0, 1)]]);
    expect(result).toBe(
      [
        `Events from ${describeDate(at(8))} to ${describeDate(at(0, 0, 1))}:`,
        `- Launch review: ${describeDate(at(10))} to ${describeDate(at(11))} (Work), at Room 4`,
        `- Offsite: ${describeDate(day, false)}, all day (Work)`,
        `- Conference: ${describeDate(day, false)} to ${describeDate(at(0, 0, 2), false)}, all day (Work)`,
      ].join("\n"),
    );
  });

  /** With no range, today is read; with only a start, the day from it. */
  test("without a range, today is read", async () => {
    const tool = new CalendarReadTool(store, () => at(15));

    const today = await tool.run({});
    await tool.run({ from_date: iso(at(9)) });

    expect(store.readRanges).toEqual([
      [day, at(0, 0, 1)],
      [at(9), at(9, 0, 1)],
    ]);
    expect(today).toBe(`No events from ${describeDate(day)} to ${describeDate(at(0, 0, 1))}.`);
  });

  /** A date the tool can't read, or a range that ends before it starts, reads nothing and tells the
   * model. */
  test.each<[Record<string, unknown>, string]>([
    [{ from_date: "friday" }, "from_date is not a date and time like 2025-01-15T14:00:00, or a day like 2025-01-15."],
    [{ to_date: "tomorrow" }, "to_date is not a date and time like 2025-01-15T14:00:00, or a day like 2025-01-15."],
    [{ from_date: "2099-01-15T12:00:00", to_date: "2099-01-15T09:00:00" }, "to_date is not after from_date."],
    [{ from_date: "2099-01-15T12:00:00", to_date: "2099-01-15T12:00:00" }, "to_date is not after from_date."],
  ])("%j is reported", async (args, message) => {
    const tool = new CalendarReadTool(store, () => new Date());

    await expect(tool.run(args)).rejects.toEqual(new ToolArgumentError(message));
    expect(store.readRanges).toEqual([]);
  });

  /** EventKit reads at most four years at once, dropping the rest unsaid: a longer range reads
   * nothing and the model is told to read it in parts; exactly the longest range is read whole. */
  test("a range longer than EventKit reads is refused", async () => {
    const tool = new CalendarReadTool(store, () => new Date());
    const longest = at(0, 0, config.calendarReadMaxDays);

    await expect(tool.run({ from_date: iso(day, false), to_date: iso(at(0, 1, config.calendarReadMaxDays)) })).rejects.toEqual(
      new ToolArgumentError(`A calendar is read at most ${config.calendarReadMaxDays} days at a time: read a longer range in parts.`),
    );
    expect(store.readRanges).toEqual([]);

    await tool.run({ from_date: iso(day, false), to_date: iso(longest) });
    expect(store.readRanges).toEqual([[day, longest]]);
  });

  /** Without access to Calendar, the tool fails saying where to allow it, which the model tells the
   * user. */
  test("no access says where to allow it", async () => {
    store.failure = new EventStoreError("calendarNoAccess");
    const tool = new CalendarReadTool(store, () => new Date());

    await expect(tool.run({})).rejects.toBe(store.failure);
    expect(new EventStoreError("calendarNoAccess").message).toContain("System Settings › Privacy & Security › Calendars");
    expect(new EventStoreError("remindersNoAccess").message).toContain("System Settings › Privacy & Security › Reminders");
    expect(new EventStoreError("noDefaultCalendar").message).toContain("Calendar's settings");
    expect(new EventStoreError("noDefaultList").message).toContain("Reminders' settings");
    expect(new EventStoreError("unsupportedRecurrence").message).toContain("in their calendar app");
  });
});

describe("calendar_event_create", () => {
  /** The user is asked about the event as it will be added, every field it is added with shown, and it
   * is added as asked: with no end, it lasts the default event duration. */
  test("an event is added as the user confirmed it", async () => {
    const tool = new CalendarEventCreateTool(store);
    const args = { title: " Launch review ", start_iso: iso(at(10)), location: "Room 4", notes: "Bring https://example.com/deck" };
    const end = new Date(at(10).getTime() + toolSettings.eventDuration * 60_000);

    const question = await words(tool.confirmation(args, new AbortController().signal, toolSettings));
    const result = await tool.run(args, new AbortController().signal, toolSettings);

    expect(question).toBe(["Add this event to your calendar?", "Launch review", `${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(end)}`, "Room 4", "Bring https://example.com/deck"].join("\n"));
    expect(store.added).toEqual([{ title: "Launch review", start: at(10), end, isAllDay: false, calendar: "", location: "Room 4", notes: "Bring https://example.com/deck" }]);
    expect(result).toBe(`Added "Launch review" to the Work calendar: ${describeDate(at(10))} to ${describeDate(end)}.`);
  });

  /** With no end, an event lasts the request's default event duration (Settings', or as
   * `change_setting` set it), in the question and the event added alike. */
  test("with no end, an event lasts the request's default event duration", async () => {
    const tool = new CalendarEventCreateTool(store);
    const args = { title: "Launch review", start_iso: iso(at(10)) };
    const settings = { ...toolSettings, eventDuration: 90 };

    const question = await words(tool.confirmation(args, new AbortController().signal, settings));
    await tool.run(args, new AbortController().signal, settings);

    expect(question).toContain(`${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(at(11, 30))}`);
    expect(store.added).toMatchObject([{ start: at(10), end: at(11, 30), isAllDay: false }]);
  });

  /** A day for the start makes an all-day event, through the day `end_iso` names; `all_day` true with a
   * timed start, or an all-day event with a timed end, is refused before the card, never its time dropped; `end_iso` sets a timed event's end. */
  test("a day makes an all-day event", async () => {
    expect(new CalendarEventCreateTool(store).draft({ title: "Offsite", start_iso: iso(day, false), end_iso: iso(at(0, 0, 2), false) }, toolSettings)).toMatchObject({ isAllDay: true, start: day, end: at(0, 0, 2) });
    expect(new CalendarEventCreateTool(store).draft({ title: "Holiday", start_iso: iso(day, false), all_day: true }, toolSettings)).toMatchObject({ isAllDay: true, start: day, end: day });
    expect(() => new CalendarEventCreateTool(store).draft({ title: "Offsite", start_iso: iso(day, false), end_iso: iso(at(15, 0, 2)) }, toolSettings)).toThrow(/all day, but end_iso gives a time of day/u);
    expect(() => new CalendarEventCreateTool(store).draft({ title: "Offsite", start_iso: iso(day, false), end_iso: iso(at(15, 0, 2)), all_day: true }, toolSettings)).toThrow(/all day, but end_iso gives a time of day/u);
    await expect(new CalendarEventCreateTool(store).confirmation({ title: "Offsite", start_iso: iso(day, false), end_iso: iso(at(15, 0, 2)), all_day: true }, new AbortController().signal, toolSettings)).rejects.toThrow(/all day, but end_iso gives a time of day/u);
    expect(new CalendarEventCreateTool(store).draft({ title: "Call", start_iso: iso(at(9)), end_iso: iso(at(9, 30)) }, toolSettings)).toMatchObject({ isAllDay: false, start: at(9), end: at(9, 30) });
    expect(new CalendarEventCreateTool(store).draft({ title: "Call", start_iso: iso(day, false), all_day: false }, toolSettings)).toMatchObject({ isAllDay: false, start: day });
    expect(() => new CalendarEventCreateTool(store).draft({ title: "Holiday", start_iso: iso(at(9)), all_day: true }, toolSettings)).toThrow(/all_day is true, but start_iso gives a time of day/u);

    const tool = new CalendarEventCreateTool(store);
    const first = LocalDateTime.spoken(day, false);
    expect(await words(tool.confirmation({ title: "Offsite", start_iso: iso(day, false) }, new AbortController().signal, toolSettings))).toBe(`Add this event to your calendar?\nOffsite\n${first}, all day`);
    expect(await words(tool.confirmation({ title: "Offsite", start_iso: iso(day, false), end_iso: iso(at(0, 0, 2), false) }, new AbortController().signal, toolSettings))).toBe(
      `Add this event to your calendar?\nOffsite\n${first} to ${LocalDateTime.spoken(at(0, 0, 2), false)}, all day`,
    );
    expect(await tool.run({ title: "Offsite", start_iso: iso(day, false) }, new AbortController().signal, toolSettings)).toBe(`Added "Offsite" to the Work calendar: ${describeDate(day, false)}, all day.`);
    expect(await tool.run({ title: "Offsite", start_iso: iso(day, false), end_iso: iso(at(0, 0, 2), false) }, new AbortController().signal, toolSettings)).toBe(
      `Added "Offsite" to the Work calendar: ${describeDate(day, false)} to ${describeDate(at(0, 0, 2), false)}, all day.`,
    );
  });

  /** Arguments it can't use are neither asked about nor added: the model is told why. */
  test.each<Record<string, unknown>>([
    { start_iso: "2099-01-15T10:00:00" },
    { title: "  ", start_iso: "2099-01-15T10:00:00" },
    { title: 7, start_iso: "2099-01-15T10:00:00" },
    { title: "Launch review" },
    { title: "Launch review", start_iso: "next friday" },
    { title: "Launch review", start_iso: "2099-01-15T10:00:00", end_iso: "later" },
    { title: "Launch review", start_iso: "2099-01-15T10:00:00", end_iso: "2099-01-15T09:00:00" },
    { title: "Offsite", start_iso: "2099-01-15", end_iso: "2099-01-14" },
  ])("%j is neither asked about nor added", async (args) => {
    const tool = new CalendarEventCreateTool(store);

    await expect(words(tool.confirmation(args, new AbortController().signal, toolSettings))).rejects.toThrow();
    await expect(tool.run(args, new AbortController().signal, toolSettings)).rejects.toBeInstanceOf(ToolArgumentError);
    expect(store.added).toEqual([]);
  });
});

describe("reminders_read", () => {
  /** Open reminders, soonest due first and those with no due date last; a day for `due_before` reads
   * through the end of it. */
  test("open reminders are read soonest first", async () => {
    store.reminders = [
      { title: "Water the plants", list: "Home", due: null, dueHasTime: false, notes: null },
      { title: "Send the deck", list: "Work", due: at(17), dueHasTime: true, notes: "the short one" },
      { title: "Pay the bill", list: "Home", due: null, dueHasTime: false, notes: "" },
      { title: "Book flights", list: "Travel", due: at(0, 0, -1), dueHasTime: false, notes: null },
    ];
    const tool = new RemindersReadTool(store);

    const result = await tool.run({ due_before: iso(day, false) });

    expect(store.dueBefore).toEqual([at(0, 0, 1)]);
    expect(result).toBe(
      [
        `Open reminders due before ${describeDate(at(0, 0, 1))}:`,
        `- Book flights (Travel), due ${describeDate(at(0, 0, -1), false)}`,
        `- Send the deck (Work), due ${describeDate(at(17))}. Notes: the short one`,
        "- Water the plants (Home)",
        "- Pay the bill (Home)",
      ].join("\n"),
    );
  });

  test("no open reminders says so", async () => {
    const tool = new RemindersReadTool(store);

    expect(await tool.run({})).toBe("No open reminders.");
    expect(await tool.run({ due_before: iso(at(12)) })).toBe(`No open reminders due before ${describeDate(at(12))}.`);
    expect(store.dueBefore).toEqual([null, at(12)]);
    await expect(tool.run({ due_before: "soon" })).rejects.toBeInstanceOf(ToolArgumentError);
  });
});

describe("reminder_create", () => {
  /** The user is asked about the reminder as it will be added, every field it is added with shown (its
   * notes too), and it is added as asked; a day for `due_iso` is due that day, with no time. */
  test("a reminder is added as the user confirmed it", async () => {
    const tool = new ReminderCreateTool(store);
    const args = { title: "Send the deck", due_iso: iso(day, false), notes: "the short one" };

    const question = await words(tool.confirmation(args));
    const result = await tool.run(args);

    expect(question).toBe(`Add this reminder?\nSend the deck\nDue ${LocalDateTime.spoken(day, false)}\nthe short one`);
    expect(store.addedReminders).toEqual([{ title: "Send the deck", list: "", due: day, dueHasTime: false, notes: "the short one" }]);
    expect(result).toBe(`Added "Send the deck" to the Reminders list, due ${describeDate(day, false)}.`);
    expect(await words(tool.confirmation({ title: "Call back" }))).toBe("Add this reminder?\nCall back");
  });

  /** A time for `due_iso` is due then, and says so. */
  test("a reminder due at a time", async () => {
    const tool = new ReminderCreateTool(store);
    const args = { title: "Call back", due_iso: iso(at(9)) };

    expect(await words(tool.confirmation(args))).toBe(`Add this reminder?\nCall back\nDue ${LocalDateTime.spoken(at(9))}`);
    expect(await tool.run(args)).toBe(`Added "Call back" to the Reminders list, due ${describeDate(at(9))}.`);
    expect(store.addedReminders).toEqual([{ title: "Call back", list: "", due: at(9), dueHasTime: true, notes: null }]);
  });

  /** With no `due_iso`, it is due at no time, and says nothing of one. */
  test("a reminder due at no time", async () => {
    const tool = new ReminderCreateTool(store);

    expect(await tool.run({ title: "Call back" })).toBe(`Added "Call back" to the Reminders list.`);
    expect(store.addedReminders).toEqual([{ title: "Call back", list: "", due: null, dueHasTime: false, notes: null }]);
  });

  test.each<Record<string, unknown>>([{}, { title: "Call back", due_iso: "soon" }, { title: "Call back", due_iso: "0025-01-15" }])("%j is neither asked about nor added", async (args) => {
    const tool = new ReminderCreateTool(store);

    expect(await words(tool.confirmation(args))).toBeNull();
    await expect(tool.run(args)).rejects.toBeInstanceOf(ToolArgumentError);
    expect(store.addedReminders).toEqual([]);
  });
});

describe("connectors", () => {
  /** Each app's switch covers its own tools, the reading one and the creating one, and only the
   * creating one asks first. */
  test("each app's switch covers its tools", async () => {
    const tools = [...calendarConnector.tools({ eventStore: store }), ...remindersConnector.tools({ eventStore: store })];
    expect(tools.map((tool) => [tool.connector, tool.name])).toEqual([
      ["calendar", "calendar_read"],
      ["calendar", "calendar_event_create"],
      ["reminders", "reminders_read"],
      ["reminders", "reminder_create"],
    ]);
    const valid = { title: "Example", start_iso: iso(at(10)) };
    expect(await Promise.all(tools.map(async (tool) => (await words(tool.confirmation(valid, new AbortController().signal, toolSettings))) !== null))).toEqual([false, true, false, true]);
  });
});

test("calendar writes disclose their fixed local provider destination", async () => {
  const provider = Object.assign(store, { calendarWriteDestination: "TabMail Voice calendar (local to this PC)" });
  const tool = new CalendarEventCreateTool(provider);
  const args = { title: "Synthetic", start_iso: iso(at(10)), calendar: "Cloud account" };
  provider.calendarWriteDestination = "Changed after tool construction";
  expect(await words(tool.confirmation(args, new AbortController().signal, toolSettings))).toContain("Destination: TabMail Voice calendar (local to this PC)");
  expect(await words(tool.confirmation(args, new AbortController().signal, toolSettings))).not.toContain("Cloud account");
  expect(await tool.run(args, new AbortController().signal, toolSettings)).toContain("to TabMail Voice calendar (local to this PC):");
  expect(store.added[0]?.calendar).toBe("");
});

/** Apple Calendar's single-event access in memory: the events it knows by id (an occurrence by id and
 * its start), and what the tools asked of it. */
class FakeEditor implements EventEditor {
  byID = new Map<string, CalendarEvent>();
  calendarList: EventCalendar[] = [{ id: "calendar-work", title: "Work", account: "iCloud", isDefault: true }];
  readonly reads: [string, Date | null][] = [];
  readonly edits: { id: string; occurrence: Date | null; scope: EventScope; changes: EventChanges }[] = [];
  readonly deleted: string[] = [];
  /** What `edit` returns; the event as it was without it. */
  saved: CalendarEvent | null = null;
  /** What the next read throws, once: a helper that exited, a request that timed out. */
  failNext: Error | null = null;
  /** The arguments of each check, in order, and what the store refuses a check or a write with. */
  readonly checks: unknown[][] = [];
  refusesCheck: EventStoreError | null = null;
  refusesWrite: EventStoreError | null = null;

  private async check(...asked: unknown[]): Promise<void> {
    this.checks.push(asked);
    if (this.refusesCheck) throw this.refusesCheck;
  }

  checkAdd(event: CalendarEvent): Promise<void> {
    return this.check(event);
  }

  checkEdit(id: string, occurrence: Date | null, scope: EventScope, changes: EventChanges): Promise<void> {
    return this.check({ id, occurrence, scope, changes });
  }

  checkDelete(id: string): Promise<void> {
    return this.check(id);
  }

  private failOnce(): void {
    const failure = this.failNext;
    this.failNext = null;
    if (failure) throw failure;
  }

  async event(id: string, occurrence: Date | null): Promise<CalendarEvent> {
    this.reads.push([id, occurrence]);
    this.failOnce();
    return this.find(id, occurrence);
  }

  private find(id: string, occurrence: Date | null): CalendarEvent {
    const found = this.byID.get(occurrence === null ? id : `${id}@${occurrence.getTime()}`) ?? this.byID.get(id);
    if (!found) throw new EventStoreError("noSuchEvent");
    return found;
  }

  async calendars(): Promise<EventCalendar[]> {
    this.failOnce();
    return this.calendarList;
  }

  async edit(id: string, occurrence: Date | null, scope: EventScope, changes: EventChanges): Promise<CalendarEvent> {
    if (this.refusesWrite) throw this.refusesWrite;
    this.edits.push({ id, occurrence, scope, changes });
    // The event saved, not a read: what the app reads is counted in `reads`.
    return this.saved ?? this.find(id, occurrence);
  }

  async delete(id: string): Promise<void> {
    if (this.refusesWrite) throw this.refusesWrite;
    this.deleted.push(id);
  }
}

function editableStore(editor: FakeEditor): FakeEventStore {
  return Object.assign(new FakeEventStore(), { editor });
}

/** The signal of a request still running. */
const live = new AbortController().signal;

/** Runs a write as the controller does: its question first, then the call the user confirmed. */
async function confirmed(tool: CalendarEventEditTool | CalendarEventDeleteTool, args: Record<string, unknown>, signal = live, settings = toolSettings): Promise<string> {
  await words(tool.confirmation(args, new AbortController().signal, settings));
  return tool.run(args, signal);
}

/** The question the model asks before every occurrence of a series is changed or deleted. */
const whichOnes = "Just this one, or all of them, past ones too?";

/** A finished request of a chat, and what TabMail replied. */
const turn = (reply: string, tool: ChatTurn["tool"] = "answer"): ChatTurn => ({ id: 0, request: "Move my standup", tool, reply, questions: [] });

/** A request in the chat `window`, after `turns`. */
const requestIn = (window: object, ...turns: ChatTurn[]): ToolSettings => ({ ...toolSettings, conversation: { window, turns } });

/** The request in which `args` was asked about and the user has answered. */
async function answered(tool: CalendarEventEditTool | CalendarEventDeleteTool, args: Record<string, unknown>): Promise<ToolSettings> {
  const window = {};
  await expect(tool.confirmation(args, live, requestIn(window))).rejects.toThrow(whichOnes);
  return requestIn(window, turn(whichOnes));
}

const weekly: EventRecurrence = { frequency: "WEEKLY", interval: 1, count: null, until: null, days: [{ weekday: 2, week: 0 }], monthDays: [], months: [], positions: [], yearWeeks: [], yearDays: [] };

/** A weekly team meeting from 10:00 to 10:30, its occurrence on `day` named by its start. */
function standup(): CalendarEvent {
  return {
    ...event("Team sync", at(10), at(10, 30)),
    id: "series-1",
    occurrence: at(10),
    calendarId: "calendar-work",
    availability: "busy",
    attendees: [
      { email: "me@example.com", name: null, status: "accepted" },
      { email: "alex@example.com", name: "Alex Example", status: "pending" },
    ],
    organizer: { email: "me@example.com", name: null },
    recurrence: weekly,
    isDetached: false,
    isInvitation: false,
  };
}

describe("the connector with single-event access", () => {
  /** Reading one event, changing and deleting it come with the store that can; only the changes ask. */
  test("the calendar's tools include reading, changing and deleting one event", async () => {
    const tools = calendarConnector.tools({ eventStore: editableStore(new FakeEditor()) });
    expect(tools.map((tool) => tool.name)).toEqual(["calendar_read", "calendar_event_create", "calendar_event_read", "calendar_event_edit", "calendar_event_delete"]);
    expect(tools.every((tool) => tool.connector === "calendar")).toBe(true);
  });
});

describe("calendar_read with single-event access", () => {
  /** Each event carries what names it to the other tools, how it repeats, who is invited, and whether
   * it shows as free or was an invitation; the first page lists the calendars events can go in. */
  test("events carry their ids, repeating, attendees and the calendars", async () => {
    const editor = new FakeEditor();
    editor.calendarList = [...editor.calendarList, { id: "calendar-team", title: "Team", account: "Exchange", isDefault: false }];
    const store = editableStore(editor);
    const invitation = { ...event("Review", at(14), at(15)), id: "event-2", availability: "free" as const, organizer: { email: "pat@example.com", name: "Pat" }, attendees: [{ email: "pat@example.com", name: "Pat", status: "accepted" }], isInvitation: true };
    store.storedEvents = [standup(), invitation, { ...event("Lunch", at(12), at(13)), id: "event-3", recurrence: { ...weekly, interval: 2, days: [{ weekday: 2, week: 1 }, { weekday: 4, week: -1 }], count: 5 }, isDetached: true }];
    const result = await new CalendarReadTool(store, () => at(8)).run({});

    expect(result.split("\n")).toEqual([
      `Events from ${describeDate(day)} to ${describeDate(at(0, 0, 1))}:`,
      `- Team sync: ${describeDate(at(10))} to ${describeDate(at(10, 30))} (Work) [event_id series-1; recurrence_id ${iso(at(10))}; repeats FREQ=WEEKLY;BYDAY=MO; attendees me@example.com (accepted), Alex Example <alex@example.com> (pending)]`,
      `- Review: ${describeDate(at(14))} to ${describeDate(at(15))} (Work) [event_id event-2; shown as free; invited by Pat <pat@example.com>; attendees Pat <pat@example.com> (accepted)]`,
      `- Lunch: ${describeDate(at(12))} to ${describeDate(at(13))} (Work) [event_id event-3; repeats FREQ=WEEKLY;INTERVAL=2;BYDAY=1MO,-1WE;COUNT=5; this occurrence changed on its own]`,
      "Calendars events can be added to (for calendar_id):",
      "- Work (iCloud), the default: calendar-work",
      "- Team (Exchange): calendar-team",
    ]);
  });

  /** A range with more events than a page lists them a page at a time, saying which; a page past the
   * last is refused; the calendars come with the first page only. */
  test("a long range is read a page at a time", async () => {
    const store = editableStore(new FakeEditor());
    const size = config.calendarReadPageSize;
    store.storedEvents = Array.from({ length: size + 1 }, (_, index) => event(`Event ${index}`, at(9), at(10)));
    const tool = new CalendarReadTool(store, () => at(8));

    const first = (await tool.run({})).split("\n");
    const second = (await tool.run({ page_index: 2 })).split("\n");

    expect(first[0]).toBe(`Events from ${describeDate(day)} to ${describeDate(at(0, 0, 1))}, page 1 of 2:`);
    expect(first.filter((line) => line.startsWith("- Event"))).toHaveLength(size);
    expect(first).toContain("More events: call calendar_read again with page_index 2.");
    expect(first).toContain("Calendars events can be added to (for calendar_id):");
    expect(second).toEqual([`Events from ${describeDate(day)} to ${describeDate(at(0, 0, 1))}, page 2 of 2:`, `- Event ${size}: ${describeDate(at(9))} to ${describeDate(at(10))} (Work)`]);
    await expect(tool.run({ page_index: 3 })).rejects.toEqual(new ToolArgumentError("page_index is past the last page, 2."));
    for (const page of [0, 1.5, "2"]) await expect(tool.run({ page_index: page })).rejects.toBeInstanceOf(ToolArgumentError);
    store.storedEvents = [];
    await expect(tool.run({ page_index: 2 })).rejects.toEqual(new ToolArgumentError("page_index is past the last page, 1."));
  });
});

describe("calendar_event_create with single-event access", () => {
  /** An event in a chosen calendar, repeating, shown as free and inviting people: the user is asked
   * about every one of those, told the invitations are emailed, and it is added so. */
  test("an event is added to a calendar, repeating, inviting people", async () => {
    const editor = new FakeEditor();
    const store = editableStore(editor);
    const tool = new CalendarEventCreateTool(store);
    const args = {
      title: "Planning",
      start_iso: iso(at(10)),
      end_iso: iso(at(11)),
      calendar_id: "calendar-work",
      transparency: "free",
      recurrence: { freq: "weekly", byDay: ["MO", "WE"], until: iso(at(0, 0, 28), false) },
      attendees: [{ email: "alex@example.com", name: "Alex Example" }, { email: "ALEX@example.com" }, { email: "sam@example.com" }],
    };
    const until = new Date(at(0, 0, 29).getTime() - 1);

    expect((await words(tool.confirmation(args, new AbortController().signal, toolSettings)))?.split("\n")).toEqual([
      "Add this event to your calendar?",
      "Planning",
      "Calendar: Work (iCloud)",
      `${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(at(11))}`,
      `Repeats every week on Monday, Wednesday, until ${LocalDateTime.spoken(until, false)}`,
      "Shown as free",
      "Invite: Alex Example <alex@example.com>, sam@example.com",
      "They are emailed an invitation.",
    ]);
    const result = await tool.run(args, new AbortController().signal, toolSettings);

    expect(store.added).toEqual([
      {
        ...event("Planning", at(10), at(11)),
        calendar: "",
        calendarId: "calendar-work",
        availability: "free",
        recurrence: { frequency: "WEEKLY", interval: 1, count: null, until, days: [{ weekday: 2, week: 0 }, { weekday: 4, week: 0 }], monthDays: [], months: [], positions: [], yearWeeks: [], yearDays: [] },
        attendees: [{ email: "alex@example.com", name: "Alex Example" }, { email: "sam@example.com", name: null }],
      },
    ]);
    expect(result).toBe(`Added "Planning" to the Work calendar: ${describeDate(at(10))} to ${describeDate(at(11))}.`);
  });

  /** An added event's id comes back; an invitee the calendar did not keep is reported, one it kept
   * (in any case) is not. */
  test("an added event's id comes back, and an invitation not kept is reported", async () => {
    const store = editableStore(new FakeEditor());
    store.addEvent = async (added) => ({ ...added, calendar: "Work", id: "event-9", attendees: [{ email: "sam@example.com", name: null, status: "pending" }] });
    const result = await new CalendarEventCreateTool(store).run({ title: "Planning", start_iso: iso(at(10)), attendees: [{ email: "Sam@example.com" }, { email: "alex@example.com" }] }, new AbortController().signal, toolSettings);
    expect(result).toBe(
      `Added "Planning" to the Work calendar: ${describeDate(at(10))} to ${describeDate(new Date(at(10).getTime() + toolSettings.eventDuration * 60_000))} (event_id event-9). The calendar did not keep the invitation for alex@example.com: they were not invited.`,
    );
  });

  /** A calendar that can't show free time keeps the event busy, and the model hears so. */
  test("an event the calendar keeps busy says so", async () => {
    const store = editableStore(new FakeEditor());
    store.addEvent = async (added) => ({ ...added, calendar: "Work", availability: "busy" });
    expect(await new CalendarEventCreateTool(store).run({ title: "Focus", start_iso: iso(at(10)), transparency: "free" }, new AbortController().signal, toolSettings)).toBe(
      `Added "Focus" to the Work calendar: ${describeDate(at(10))} to ${describeDate(new Date(at(10).getTime() + toolSettings.eventDuration * 60_000))}. The calendar can't show events as free, so it shows as busy.`,
    );
    const editor = new FakeEditor();
    editor.byID.set("event-1", { ...event("Focus", at(10), at(11)), id: "event-1", availability: "busy" });
    expect(await confirmed(new CalendarEventEditTool(editor), { event_id: "event-1", transparency: "free" })).toBe(
      `Changed "Focus": ${describeDate(at(10))} to ${describeDate(at(11))} (event_id event-1). The calendar can't show events as free, so it shows as busy.`,
    );
  });

  /** Without transparency, an event with people or a recurrence is added busy, as it was asked. */
  test("an event is added busy unless asked otherwise", async () => {
    const store = editableStore(new FakeEditor());
    const tool = new CalendarEventCreateTool(store);
    const args = { title: "Planning", start_iso: iso(at(10)), attendees: [{ email: "alex@example.com" }] };
    expect(await words(tool.confirmation(args, new AbortController().signal, toolSettings))).not.toContain("free");
    await tool.run(args, new AbortController().signal, toolSettings);
    expect(store.added.at(-1)?.availability).toBe("busy");
  });

  /** A calendar_id no calendar has is not asked about; adding goes to the store, which refuses it. */
  test("an unknown calendar is not asked about", async () => {
    const tool = new CalendarEventCreateTool(editableStore(new FakeEditor()));
    await expect(words(tool.confirmation({ title: "Planning", start_iso: iso(at(10)), calendar_id: "calendar-gone" }, new AbortController().signal, toolSettings))).rejects.toEqual(new EventStoreError("noSuchCalendar"));
  });

  /** Where the store can't do them, invitations, repeating, a chosen calendar and showing as free are
   * refused before anything is asked or added, and the model told what to leave out. */
  test.each<Record<string, unknown>>([
    { calendar_id: "calendar-work" },
    { transparency: "free" },
    { attendees: [{ email: "alex@example.com" }] },
    { recurrence: { freq: "DAILY" } },
  ])("without single-event access, %j is refused", async (extra) => {
    const tool = new CalendarEventCreateTool(store);
    const args = { title: "Planning", start_iso: iso(at(10)), ...extra };
    await expect(words(tool.confirmation(args, new AbortController().signal, toolSettings))).rejects.toThrow();
    await expect(tool.run(args, new AbortController().signal, toolSettings)).rejects.toThrow(/can't invite people, repeat events, choose a calendar or show an event as free/);
    expect(store.added).toEqual([]);
  });

  /** Busy, the default, and no one invited ask for nothing the store lacks: without single-event
   * access they are added. */
  test.each<Record<string, unknown>>([{ transparency: "busy" }, { attendees: [] }])("without single-event access, %j is added", async (extra) => {
    const tool = new CalendarEventCreateTool(store);
    const args = { title: "Planning", start_iso: iso(at(10)), ...extra };
    await expect(words(tool.confirmation(args, new AbortController().signal, toolSettings))).resolves.toContain("Planning");
    await tool.run(args, new AbortController().signal, toolSettings);
    expect(store.added).toHaveLength(1);
    expect(store.added[0]).toMatchObject({ title: "Planning", start: at(10) });
  });

  /** Recurrences Calendar can't keep, or that aren't recurrences, and people without an address are
   * refused before anything is asked or added. */
  test.each<[unknown, string]>([
    ["weekly", "recurrence is not an object."],
    [{ freq: "HOURLY" }, "recurrence.freq must be DAILY, WEEKLY, MONTHLY or YEARLY."],
    [{ freq: "DAILY", interval: 0 }, "recurrence.interval is not a whole number of 1 or more."],
    [{ freq: "DAILY", count: 2.5 }, "recurrence.count is not a whole number of 1 or more."],
    [{ freq: "DAILY", count: 1e100 }, "recurrence.count is not a whole number of 1 or more."],
    [{ freq: "DAILY", interval: 2 ** 53 }, "recurrence.interval is not a whole number of 1 or more."],
    [{ freq: "DAILY", count: 3, until: "2099-01-15" }, "recurrence takes count or until, not both."],
    [{ freq: "DAILY", until: "soon" }, "recurrence.until is not a date and time like 2025-01-15T14:00:00, or a day like 2025-01-15."],
    [{ freq: "DAILY", until: "2020-01-15" }, "recurrence.until is before the event starts."],
    [{ freq: "DAILY", byDay: ["MO"] }, "recurrence.byDay needs WEEKLY, MONTHLY or YEARLY."],
    [{ freq: "WEEKLY", byDay: ["2MO"] }, "A WEEKLY recurrence.byDay takes days alone, like MO, without a week number."],
    [{ freq: "WEEKLY", byDay: ["MONDAY"] }, 'recurrence.byDay has "MONDAY", which is not valid there.'],
    [{ freq: "MONTHLY", byDay: ["0MO"] }, 'recurrence.byDay has "0MO", which is not valid there.'],
    [{ freq: "MONTHLY", byDay: "MO" }, "recurrence.byDay is not a list."],
    [{ freq: "WEEKLY", byMonthDay: [15] }, "recurrence.byMonthDay needs MONTHLY."],
    [{ freq: "MONTHLY", byMonthDay: [32] }, "recurrence.byMonthDay has 32, which is not valid there."],
    [{ freq: "MONTHLY", byMonthDay: [0] }, "recurrence.byMonthDay has 0, which is not valid there."],
    [{ freq: "YEARLY", byDay: ["54MO"] }, 'recurrence.byDay has "54MO", which is not valid there.'],
    [{ freq: "YEARLY", byDay: ["-54MO"] }, 'recurrence.byDay has "-54MO", which is not valid there.'],
    [{ freq: "MONTHLY", byMonthDay: [-32] }, "recurrence.byMonthDay has -32, which is not valid there."],
    [{ freq: "MONTHLY", byMonth: [3] }, "recurrence.byMonth needs YEARLY."],
    [{ freq: "YEARLY", byMonth: [13] }, "recurrence.byMonth has 13, which is not valid there."],
    [{ freq: "YEARLY", byMonth: [0] }, "recurrence.byMonth has 0, which is not valid there."],
  ])("recurrence %j is refused", async (recurrence, message) => {
    const tool = new CalendarEventCreateTool(editableStore(new FakeEditor()));
    const args = { title: "Planning", start_iso: iso(at(10)), recurrence };
    await expect(words(tool.confirmation(args, new AbortController().signal, toolSettings))).rejects.toThrow();
    await expect(tool.run(args, new AbortController().signal, toolSettings)).rejects.toEqual(new ToolArgumentError(message));
  });

  test.each<unknown>([[{ name: "Alex" }], [{ email: "Alex Example" }], ["alex@example.com"], "alex@example.com"])("attendees %j are refused", async (attendees) => {
    const tool = new CalendarEventCreateTool(editableStore(new FakeEditor()));
    await expect(tool.run({ title: "Planning", start_iso: iso(at(10)), attendees }, new AbortController().signal, toolSettings)).rejects.toBeInstanceOf(ToolArgumentError);
  });

  /** A monthly recurrence by weekday and week, a yearly one by month and a monthly one by day are
   * kept as Calendar's rules say them; days may be lowercase, a week counts back to -53 and a day of the
   * month to -31; a timed until is exact. */
  test("monthly and yearly recurrences", async () => {
    const tool = new CalendarEventCreateTool(editableStore(new FakeEditor()));
    const draft = (recurrence: unknown) => tool.draft({ title: "Review", start_iso: iso(at(10)), recurrence }, toolSettings).recurrence;
    expect(draft({ freq: "MONTHLY", byDay: ["-1FR", "+2TU"], count: 6 })).toMatchObject({ frequency: "MONTHLY", days: [{ weekday: 6, week: -1 }, { weekday: 3, week: 2 }], count: 6 });
    expect(draft({ freq: "MONTHLY", byMonthDay: [1, -1], interval: 3 })).toMatchObject({ monthDays: [1, -1], interval: 3 });
    expect(draft({ freq: "YEARLY", byMonth: [1, 7], until: iso(at(18, 0, 400)) })).toMatchObject({ months: [1, 7], until: at(18, 0, 400) });
    expect(draft({ freq: "WEEKLY", byDay: ["mo", "fr"] })).toMatchObject({ days: [{ weekday: 2, week: 0 }, { weekday: 6, week: 0 }] });
    expect(draft({ freq: "YEARLY", byDay: ["-53MO"] })).toMatchObject({ days: [{ weekday: 2, week: -53 }] });
    expect(draft({ freq: "MONTHLY", byMonthDay: [-31] })).toMatchObject({ monthDays: [-31] });
    expect(await words(tool.confirmation({ title: "Review", start_iso: iso(at(10)), recurrence: { freq: "MONTHLY", byDay: ["-1FR"], interval: 2, count: 6 } }, new AbortController().signal, toolSettings))).toContain(
      "Repeats every 2 months on the last Friday, 6 times",
    );
    expect(await words(tool.confirmation({ title: "Review", start_iso: iso(at(10)), recurrence: { freq: "YEARLY", byMonth: [3] } }, new AbortController().signal, toolSettings))).toContain("Repeats every year in March");
    expect(await words(tool.confirmation({ title: "Review", start_iso: iso(at(10)), recurrence: { freq: "MONTHLY", byMonthDay: [15] } }, new AbortController().signal, toolSettings))).toContain("Repeats every month on day 15");
    // A week with no word of its own is said by its number.
    expect(await words(tool.confirmation({ title: "Review", start_iso: iso(at(10)), recurrence: { freq: "YEARLY", byDay: ["20MO"] } }, new AbortController().signal, toolSettings))).toContain("Repeats every year on the week 20 Monday");
    // `{}` is no recurrence for a new event.
    expect(draft({})).toBeUndefined();
  });
});

describe("calendar_event_read", () => {
  /** By id (and an occurrence by its start), the event in full: when, where, how it repeats, who
   * organizes and attends it, its notes and its ids. */
  test("an event is read by its id", async () => {
    const editor = new FakeEditor();
    const meeting = { ...standup(), location: "Room 4", notes: "Agenda: https://example.com/agenda" };
    editor.byID.set("series-1", meeting);
    const tool = new CalendarEventReadTool(editableStore(editor), editor);

    const result = await tool.run({ event_id: "series-1", recurrence_id: iso(at(10)) });

    // Reading asks no question.
    expect(tool.confirmation()).toBeNull();
    expect(editor.reads).toEqual([["series-1", at(10)]]);
    expect(result.split("\n")).toEqual([
      "Team sync",
      `When: ${describeDate(at(10))} to ${describeDate(at(10, 30))}`,
      "Calendar: Work (calendar_id calendar-work)",
      "Location: Room 4",
      "Repeats: FREQ=WEEKLY;BYDAY=MO",
      "Shown as: busy",
      "Organizer: me@example.com",
      "Attendees: me@example.com (accepted), Alex Example <alex@example.com> (pending)",
      "Notes: Agenda: https://example.com/agenda",
      "event_id series-1",
      `recurrence_id ${iso(at(10))}`,
    ]);
    editor.byID.set("event-2", { ...event("Review", at(14), at(15)), id: "event-2", organizer: { email: "pat@example.com", name: "Pat" }, isInvitation: true, isDetached: true });
    expect(await tool.run({ event_id: "event-2" })).toContain("Organizer: Pat <pat@example.com> (the user was invited, so only the organizer can change it)");
    expect(await tool.run({ event_id: "event-2" })).toContain("This occurrence was changed on its own.");
    await expect(tool.run({ event_id: "gone" })).rejects.toEqual(new EventStoreError("noSuchEvent"));
    // An answer Calendar doesn't know is left unsaid.
    editor.byID.set("event-3", { ...event("Retro", at(14), at(15)), id: "event-3", attendees: [{ email: "sam@example.com", name: "Sam", status: "unknown" }] });
    expect((await tool.run({ event_id: "event-3" })).split("\n")).toContain("Attendees: Sam <sam@example.com>");
  });

  /** Without an id, by when it starts (and its title, any case): every event starting then. */
  test("an event is found by when it starts", async () => {
    const editor = new FakeEditor();
    const store = editableStore(editor);
    store.storedEvents = [{ ...event("Launch review", at(10), at(11)), id: "event-1" }, { ...event("Lunch", at(10), at(11)), id: "event-2" }, { ...event("Earlier", at(9), at(11)), id: "event-3" }, { ...event("Later", new Date(at(10).getTime() + config.calendarEventStartTolerance), at(11)), id: "event-4" }];
    const tool = new CalendarEventReadTool(store, editor);

    expect(await tool.run({ start_iso: iso(at(10)), title: "launch REVIEW" })).toContain("event_id event-1");
    const both = await tool.run({ start_iso: iso(at(10)) });
    expect(both).toContain("event_id event-1");
    expect(both).toContain("event_id event-2");
    expect(both).not.toContain("event-3");
    expect(both).not.toContain("event-4");
    expect(store.readRanges[0]).toEqual([at(10), new Date(at(10).getTime() + config.calendarEventStartTolerance)]);
    expect(await tool.run({ start_iso: iso(at(10)), title: "Dinner" })).toBe(`No event starts at ${describeDate(at(10))} titled "Dinner".`);
    expect(await tool.run({ start_iso: iso(day, false) })).toBe(`No event starts at ${describeDate(day, false)}.`);
    await expect(tool.run({})).rejects.toBeInstanceOf(ToolArgumentError);
    await expect(tool.run({ start_iso: "soon" })).rejects.toBeInstanceOf(ToolArgumentError);
  });
});

describe("calendar_event_edit", () => {
  let editor: FakeEditor;
  let tool: CalendarEventEditTool;
  beforeEach(() => {
    editor = new FakeEditor();
    editor.byID.set("event-1", { ...event("Launch review", at(10), at(10, 30), { location: "Room 4" }), id: "event-1", attendees: [], organizer: null, recurrence: null });
    editor.byID.set("series-1", standup());
    tool = new CalendarEventEditTool(editor);
  });

  const lastChanges = () => editor.edits.at(-1)?.changes;
  /** The occurrence on `day` alone. */
  const one = { event_id: "series-1", which_ones: "one", recurrence_id: iso(at(10)) };

  /** A change between all day and timed is given whole, as make_all_day {first_day, last_day} or
   * make_timed {start_iso, end_iso}; every other way of asking for it (all_day, a field missing or of
   * the wrong kind, a time of the other kind alone, both objects, an object beside start_iso/end_iso) is
   * refused before the card, naming the fields it needs, and nothing is written. The default event
   * duration never makes up a missing time. */
  test("a change between all day and timed is given whole, as make_all_day or make_timed", async () => {
    editor.byID.set("trip", { ...event("Trip", day, new Date(at(0, 0, 3).getTime() - 1000), { allDay: true }), id: "trip" });
    const bothForms = /takes no all_day\. .*make_all_day \{first_day, last_day\}.*make_timed \{start_iso, end_iso\}/u;
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ event_id: "trip", all_day: false }, /takes no all_day/u],
      [{ event_id: "trip", all_day: false, start_iso: iso(at(9)), end_iso: iso(at(18)) }, /takes no all_day/u],
      [{ event_id: "event-1", all_day: true }, /takes no all_day/u],
      [{ event_id: "trip", all_day: true }, /takes no all_day/u],
      [{ event_id: "trip", start_iso: iso(at(9)) }, /all-day event, and the edit gives a time of day.*make_timed \{start_iso, end_iso\}/u],
      [{ event_id: "trip", end_iso: iso(at(18)) }, /all-day event, and the edit gives a time of day/u],
      [{ event_id: "event-1", start_iso: iso(at(0, 0, 1), false) }, /timed event, and the edit gives a date without a time of day.*make_all_day \{first_day, last_day\}/u],
      [{ event_id: "trip", make_timed: { start_iso: iso(at(9)) } }, /make_timed needs both start_iso and end_iso, each a date and a time of day/u],
      [{ event_id: "trip", make_timed: { end_iso: iso(at(18)) } }, /make_timed needs both start_iso and end_iso/u],
      [{ event_id: "trip", make_timed: { start_iso: iso(day, false), end_iso: iso(at(18)) } }, /make_timed needs both start_iso and end_iso/u],
      [{ event_id: "trip", make_timed: "9 to 5" }, /make_timed needs both start_iso and end_iso/u],
      [{ event_id: "event-1", make_all_day: {} }, /make_all_day needs both first_day and last_day, each a date without a time of day/u],
      [{ event_id: "event-1", make_all_day: { first_day: iso(day, false) } }, /make_all_day needs both first_day and last_day/u],
      [{ event_id: "event-1", make_all_day: { first_day: iso(day, false), last_day: iso(at(18)) } }, /make_all_day needs both first_day and last_day/u],
      [{ event_id: "event-1", make_all_day: { first_day: iso(at(0, 0, 2), false), last_day: iso(day, false) } }, /last_day is before its first_day/u],
      [{ event_id: "trip", make_timed: { start_iso: iso(at(18)), end_iso: iso(at(9)) } }, /make_timed's end_iso is before its start_iso/u],
      [{ event_id: "event-1", make_all_day: { first_day: iso(day, false), last_day: iso(day, false) }, make_timed: { start_iso: iso(at(9)), end_iso: iso(at(10)) } }, /not both/u],
      [{ event_id: "trip", make_timed: { start_iso: iso(at(9)), end_iso: iso(at(18)) }, start_iso: iso(at(9)) }, /give no start_iso or end_iso beside it/u],
      [{ event_id: "trip", make_timed: { start_iso: iso(at(9)), end_iso: iso(at(18)) }, end_iso: iso(at(20)) }, /give no start_iso or end_iso beside it/u],
      [{ event_id: "event-1", make_all_day: { first_day: iso(day, false), last_day: iso(day, false) }, end_iso: iso(at(0, 0, 2), false) }, /give no start_iso or end_iso beside it/u],
    ];
    for (const [args, reason] of refused) {
      const writes = editor.edits.length;
      await expect(confirmed(tool, args, live, { ...toolSettings, eventDuration: 90 })).rejects.toThrow(reason);
      expect(editor.edits.length).toBe(writes);
    }
    // all_day is refused naming both whole forms, so either direction can be asked for next.
    for (const [args] of refused.slice(0, 4)) await expect(confirmed(tool, args, live)).rejects.toThrow(bothForms);
    expect(editor.edits).toEqual([]);

    await confirmed(tool, { event_id: "trip", make_timed: { start_iso: iso(at(9)), end_iso: iso(at(18)) } }, live, { ...toolSettings, eventDuration: 90 });
    expect(lastChanges()).toMatchObject({ start: at(9), end: at(18), isAllDay: false });
    await confirmed(tool, { event_id: "event-1", make_all_day: { first_day: iso(at(0, 0, 1), false), last_day: iso(at(0, 0, 2), false) } }, live);
    expect(lastChanges()).toMatchObject({ start: at(0, 0, 1), end: at(0, 0, 2), isAllDay: true });
    // Null, which a model may fill unused fields with, is not given.
    await confirmed(tool, { event_id: "event-1", title: "Kickoff", make_all_day: null, make_timed: null, all_day: null }, live);
    expect(lastChanges()).toEqual({ title: "Kickoff", invite: [], uninvite: [], exclude: [] });
    await confirmed(tool, { event_id: "trip", make_timed: { start_iso: iso(at(10)), end_iso: iso(at(11)) }, make_all_day: null }, live);
    expect(lastChanges()).toMatchObject({ start: at(10), end: at(11), isAllDay: false });
    // Given for an event already of that kind, it sets its times.
    await confirmed(tool, { event_id: "trip", make_all_day: { first_day: iso(at(0, 0, 4), false), last_day: iso(at(0, 0, 5), false) } }, live);
    expect(lastChanges()).toMatchObject({ start: at(0, 0, 4), end: at(0, 0, 5), isAllDay: true });
    await confirmed(tool, { event_id: "event-1", make_timed: { start_iso: iso(at(13)), end_iso: iso(at(14)) } }, live);
    expect(lastChanges()).toMatchObject({ start: at(13), end: at(14), isAllDay: false });
  });

  /** How an event repeats is never changed, nor is an event made to repeat: refused before anything
   * is asked, whatever else the edit gives and whichever occurrences it means. */
  test("a repeat rule is refused", async () => {
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", isDetached: true });
    for (const recurrence of [{ freq: "DAILY", count: 3 }, {}]) {
      for (const args of [{ event_id: "series-1" }, { event_id: "series-1", which_ones: "one", recurrence_id: iso(at(10)), title: "Sync" }, { event_id: "series-1", which_ones: "from_a_date_on", recurrence_id: iso(at(10, 0, 7)) }, { event_id: "series-1/moved" }]) {
        await expect(confirmed(tool, { ...args, recurrence }, live)).rejects.toThrow(/I can't change when a series repeats, so nothing was changed\. You can do it in your calendar app\./u);
      }
      await expect(confirmed(tool, { event_id: "event-1", title: "Kickoff", recurrence }, live)).rejects.toThrow(/I can't make an event repeat, so nothing was changed\. You can do it in your calendar app\./u);
    }
    expect(editor.checks).toEqual([]);
    expect(editor.edits).toEqual([]);
    // Null, which a model may fill unused fields with, is not given.
    await confirmed(tool, { event_id: "event-1", title: "Kickoff", recurrence: null }, live);
    expect(lastChanges()).toEqual({ title: "Kickoff", invite: [], uninvite: [], exclude: [] });
  });

  /** A new start alone keeps the event's length; both set both. The user is asked about the event as
   * it is and the change. */
  test("a moved event keeps its length", async () => {
    const args = { event_id: "event-1", start_iso: iso(at(15)) };
    expect((await words(tool.confirmation(args, new AbortController().signal, toolSettings)))?.split("\n")).toEqual([
      "Change this event?",
      "Launch review",
      `${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(at(10, 30))}`,
      `New time: ${LocalDateTime.spoken(at(15))} to ${LocalDateTime.spoken(at(15, 30))}`,
    ]);
    expect(await tool.run(args, live)).toBe(`Changed "Launch review": ${describeDate(at(10))} to ${describeDate(at(10, 30))} (event_id event-1).`);
    expect(editor.edits).toEqual([{ id: "event-1", occurrence: null, scope: "all", changes: { start: at(15), end: at(15, 30), isAllDay: false, invite: [], uninvite: [], exclude: [] } }]);

    await confirmed(tool, { event_id: "event-1", start_iso: iso(at(9)), end_iso: iso(at(11)) }, live);
    expect(lastChanges()).toMatchObject({ start: at(9), end: at(11) });
    await expect(confirmed(tool, { event_id: "event-1", start_iso: iso(at(9)), end_iso: iso(at(8)) }, live)).rejects.toEqual(new ToolArgumentError("end_iso is before start_iso."));
  });

  /** A new end alone changes only when the event ends: the start stays, on the card and in the write,
   * for a timed event and for an all-day one that stays all day, as Google Calendar does. An end
   * before the start is refused before the card, with nothing written. */
  test("an end alone keeps the start", async () => {
    const args = { event_id: "event-1", end_iso: iso(at(11)) };
    expect((await words(tool.confirmation(args, new AbortController().signal, toolSettings)))?.split("\n")).toEqual([
      "Change this event?",
      "Launch review",
      `${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(at(10, 30))}`,
      `New time: ${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(at(11))}`,
    ]);
    await tool.run(args, live);
    expect(lastChanges()).toMatchObject({ start: at(10), end: at(11), isAllDay: false });

    editor.byID.set("trip", { ...event("Trip", day, new Date(at(0, 0, 3).getTime() - 1000), { allDay: true }), id: "trip" });
    await confirmed(tool, { event_id: "trip", end_iso: iso(at(0, 0, 4), false) }, live);
    expect(lastChanges()).toMatchObject({ start: day, end: at(0, 0, 4), isAllDay: true });
    await confirmed(tool, { event_id: "trip", end_iso: iso(day, false) }, live);
    expect(lastChanges()).toMatchObject({ start: day, end: day, isAllDay: true });

    const writes = editor.edits.length;
    await expect(confirmed(tool, { event_id: "event-1", end_iso: iso(at(9)) }, live)).rejects.toThrow(/end_iso alone changes only the end and keeps the start/u);
    await expect(confirmed(tool, { event_id: "trip", end_iso: iso(at(0, 0, -1), false) }, live)).rejects.toThrow(/end_iso alone changes only the end and keeps the start/u);
    expect(editor.edits.length).toBe(writes);
  });

  /** An all-day event moved keeps its days; given both, it spans them. */
  test("an all-day event moved keeps its days", async () => {
    editor.byID.set("trip", { ...event("Trip", day, new Date(at(0, 0, 3).getTime() - 1000), { allDay: true }), id: "trip" });
    await confirmed(tool, { event_id: "trip", start_iso: iso(at(0, 0, 7), false) }, live);
    expect(lastChanges()).toMatchObject({ start: at(0, 0, 7), end: at(0, 0, 9), isAllDay: true });
    await confirmed(tool, { event_id: "trip", end_iso: iso(at(0, 0, 5), false) }, live);
    expect(lastChanges()).toMatchObject({ start: day, end: at(0, 0, 5), isAllDay: true });
    await confirmed(tool, { event_id: "trip", start_iso: iso(at(0, 0, 10), false), end_iso: iso(at(0, 0, 13), false) }, live);
    expect(lastChanges()).toMatchObject({ start: at(0, 0, 10), end: at(0, 0, 13), isAllDay: true });
  });

  /** Title, place, notes and free or busy change as given; "" removes a place or notes; every one is
   * shown to the user. */
  test("empty lists change nothing more", async () => {
    // The model may send every list, empty: a single event's title changes, nothing else asked of it.
    const args = { event_id: "event-1", title: "Kickoff", exdates_add: [], add_attendees: [], remove_attendees: [] };
    expect((await words(tool.confirmation(args, new AbortController().signal, toolSettings)))?.split("\n").slice(3)).toEqual(["New title: Kickoff"]);
    await tool.run(args, live);
    expect(lastChanges()).toEqual({ title: "Kickoff", invite: [], uninvite: [], exclude: [] });
  });

  test("the event's fields change as given", async () => {
    const args = { event_id: "event-1", title: "Kickoff", location: "", notes: "Bring https://example.com/deck", transparency: "free" };
    expect((await words(tool.confirmation(args, new AbortController().signal, toolSettings)))?.split("\n").slice(3)).toEqual(["New title: Kickoff", "Remove the location", "New notes: Bring https://example.com/deck", "Shown as free"]);
    await confirmed(tool, args, live);
    expect(lastChanges()).toEqual({ title: "Kickoff", location: "", notes: "Bring https://example.com/deck", availability: "free", invite: [], uninvite: [], exclude: [] });
    expect((await words(tool.confirmation({ event_id: "event-1", location: "Room 5", notes: " " }, new AbortController().signal, toolSettings)))?.split("\n").slice(3)).toEqual(["New location: Room 5", "Remove the notes"]);
  });

  /** People are invited and removed by email, the user told they are emailed; one not on the event
   * is ignored, and "*" names no one. */
  test("people are invited and removed", async () => {
    const args = { ...one, add_attendees: [{ email: "sam@example.com", name: "Sam" }], remove_attendees: [{ email: "ALEX@example.com" }, { email: "nobody@example.com" }] };
    const question = (await words(tool.confirmation(args, new AbortController().signal, toolSettings)))?.split("\n");
    expect(question?.slice(3)).toEqual([`Only the occurrence on ${LocalDateTime.spoken(at(10), false)}`, "Invite: Sam <sam@example.com>", "They are emailed an invitation.", "Remove: alex@example.com", "They are emailed that they are no longer invited.", "Its attendees are emailed the change."]);
    await confirmed(tool, args, live);
    expect(editor.edits.at(-1)).toMatchObject({ id: "series-1", occurrence: at(10), scope: "thisOnly", changes: { invite: [{ email: "sam@example.com", name: "Sam" }], uninvite: ["alex@example.com"] } });
    await expect(confirmed(tool, { ...one, remove_attendees: [{ email: "*" }] }, live)).rejects.toEqual(new ToolArgumentError("Nothing to change: give the fields to change."));
    await expect(confirmed(tool, { ...one, remove_attendees: [{ name: "Alex" }] }, live)).rejects.toEqual(new ToolArgumentError("remove_attendees has an item without an email."));
    await expect(confirmed(tool, { ...one, remove_attendees: "alex@example.com" }, live)).rejects.toBeInstanceOf(ToolArgumentError);
  });

  /** An event whose one attendee is its organizer, the user (as Calendar keeps an event once everyone
   * else is removed), emails no one, and its question says nobody is. */
  test("an event with only its organizer emails no one", async () => {
    editor.byID.set("event-1", { ...standup(), id: "event-1", recurrence: null, attendees: [{ email: "Me@Example.com", name: null, status: "accepted" }] });
    const question = await words(tool.confirmation({ event_id: "event-1", title: "Kickoff" }, new AbortController().signal, toolSettings));
    expect(question?.split("\n").slice(3)).toEqual(["New title: Kickoff"]);
    expect(question).not.toContain("emailed");
  });

  /** Only the people the user was shown are removed: someone invited in Calendar while the question
   * is open stays invited. */
  test("someone added while asked is not removed", async () => {
    const args = { ...one, remove_attendees: [{ email: "alex@example.com" }] };
    expect(await words(tool.confirmation(args, new AbortController().signal, toolSettings))).toContain("Remove: alex@example.com");
    const sam = { email: "sam@example.com", name: "Sam", status: "pending" };
    editor.byID.set("series-1", { ...standup(), attendees: [...(standup().attendees ?? []), sam] });
    await tool.run(args, live);
    expect(lastChanges()?.uninvite).toEqual(["alex@example.com"]);
  });

  /** The change made is the one confirmed: an event changed in Calendar while the question is open
   * gets the times the user was shown, and loses only the people the question named. */
  test("an event changed while asked gets the change confirmed", async () => {
    const args = { event_id: "event-1", start_iso: iso(at(14)), remove_attendees: [{ email: "sam@example.com" }] };
    expect(await words(tool.confirmation(args, new AbortController().signal, toolSettings))).toContain(`New time: ${LocalDateTime.spoken(at(14))} to ${LocalDateTime.spoken(at(14, 30))}`);
    const sam = { email: "sam@example.com", name: "Sam", status: "pending" };
    editor.byID.set("event-1", { ...editor.byID.get("event-1")!, end: at(13), attendees: [sam] });
    await tool.run(args, live);
    expect(lastChanges()).toMatchObject({ start: at(14), end: at(14, 30), uninvite: [] });
  });

  /** The organizer, the user, is never removed from their own event, even when named. */
  test("the organizer is not removed", async () => {
    const args = { ...one, remove_attendees: [{ email: "Me@example.com" }, { email: "alex@example.com" }] };
    const question = await words(tool.confirmation(args, new AbortController().signal, toolSettings));
    expect(question).toContain("Remove: alex@example.com");
    expect(question).not.toContain("me@example.com");
    await tool.run(args, live);
    expect(lastChanges()?.uninvite).toEqual(["alex@example.com"]);
    await expect(words(tool.confirmation({ ...one, remove_attendees: [{ email: "me@example.com" }] }, new AbortController().signal, toolSettings))).rejects.toThrow("Nothing to change");
  });

  /** The model hears of an invitee the calendar did not keep. */
  test("an invitation the calendar did not keep is reported", async () => {
    editor.saved = standup();
    const result = await confirmed(tool, { ...one, add_attendees: [{ email: "sam@example.com" }, { email: "alex@example.com" }] }, live);
    expect(result).toBe(`Changed "Team sync": ${describeDate(at(10))} to ${describeDate(at(10, 30))} (event_id series-1, recurrence_id ${iso(at(10))}). The calendar did not keep the invitation for sam@example.com: they were not invited.`);
  });

  /** One occurrence changes as it is named; every one, once the user has answered, and its card says
   * that past ones change too. New times need the occurrence they are for. */
  test("a repeating event changes over the occurrences asked", async () => {
    await confirmed(tool, { ...one, title: "Sync" }, live);
    expect(editor.edits.at(-1)).toMatchObject({ occurrence: at(10), scope: "thisOnly" });
    expect((await words(tool.confirmation({ ...one, title: "Sync" }, live, toolSettings)))?.split("\n")[3]).toBe(`Only the occurrence on ${LocalDateTime.spoken(at(10), false)}`);
    await confirmed(tool, { ...one, start_iso: iso(at(10, 0, 1)) }, live);
    expect(editor.edits.at(-1)).toMatchObject({ scope: "thisOnly", changes: { start: at(10, 0, 1), end: at(10, 30, 1) } });

    const every = { ...one, which_ones: "every_one", start_iso: iso(at(9)) };
    const settings = await answered(tool, every);
    expect((await words(tool.confirmation(every, live, settings)))?.split("\n").slice(3, 6)).toEqual([
      "Every occurrence, past ones too",
      `New time: ${LocalDateTime.spoken(at(9))} to ${LocalDateTime.spoken(at(9, 30))}`,
      "Every occurrence moves by as much, and any deleted from the series come back.",
    ]);
    await tool.run(every, live);
    expect(editor.edits.at(-1)).toMatchObject({ occurrence: at(10), scope: "all", changes: { start: at(9), end: at(9, 30) } });

    const unnamed = { event_id: "series-1", which_ones: "every_one", start_iso: iso(at(9)) };
    await expect(tool.confirmation(unnamed, live, settings)).rejects.toEqual(new ToolArgumentError("A repeating event's new start_iso or end_iso needs recurrence_id: the occurrence those times are for."));
    // A single event has no occurrences to choose from, whatever the call gives.
    for (const which_ones of ["one", "from_a_date_on", "every_one", "not_said", undefined]) {
      await confirmed(tool, { event_id: "event-1", recurrence_id: iso(at(10)), which_ones, title: "Kickoff" }, live);
      expect(editor.edits.at(-1)).toMatchObject({ id: "event-1", scope: "all" });
    }
  });

  /** Dates taken out of a series name themselves: deleted without the question, whichever occurrences
   * the call means, on a card of their own that says the rest stays. */
  test("dates are deleted from a series", async () => {
    const dropped = [iso(at(10, 0, 7)), iso(at(10, 0, 14))];
    for (const more of [{}, { which_ones: "one", recurrence_id: dropped[0] }, { which_ones: "every_one" }, { which_ones: "not_said" }]) {
      const args = { event_id: "series-1", exdates_add: dropped, ...more };
      expect((await words(tool.confirmation(args, live, toolSettings)))?.split("\n")).toEqual([
        "Delete these occurrences?",
        "Team sync",
        LocalDateTime.spoken(at(10, 0, 7)),
        LocalDateTime.spoken(at(10, 0, 14)),
        "The rest of the series stays.",
        "Its attendees are emailed the change.",
      ]);
      expect(await tool.run(args, live)).toBe(`Deleted from the series "Team sync": ${describeDate(at(10, 0, 7))}; ${describeDate(at(10, 0, 14))}. The rest of the series stays.`);
      expect(editor.edits.at(-1)).toEqual({ id: "series-1", occurrence: null, scope: "all", changes: { invite: [], uninvite: [], exclude: [at(10, 0, 7), at(10, 0, 14)] } });
    }
    // The card shows the first date named, as it is there.
    expect(editor.reads.at(-1)).toEqual(["series-1", at(10, 0, 7)]);
    // Of an all-day series, days without a time; without guests, nobody is told.
    editor.byID.set("days", { ...standup(), id: "days", title: "Market", start: at(0), end: at(0), occurrence: at(0), isAllDay: true, attendees: [], organizer: null });
    const days = { event_id: "days", exdates_add: [iso(at(0, 0, 7), false), iso(at(0, 0, 14), false)] };
    expect((await words(tool.confirmation(days, live, toolSettings)))?.split("\n")).toEqual([
      "Delete these occurrences?",
      "Market",
      LocalDateTime.spoken(at(0, 0, 7), false),
      LocalDateTime.spoken(at(0, 0, 14), false),
      "The rest of the series stays.",
    ]);
    expect(await tool.run(days, live)).toBe(`Deleted from the series "Market": ${LocalDateTime.describe(at(0, 0, 7), false)}; ${LocalDateTime.describe(at(0, 0, 14), false)}. The rest of the series stays.`);
    const writes = editor.edits.length;
    for (const refused of [{ event_id: "event-1", exdates_add: dropped }, { event_id: "series-1", exdates_add: ["soon"] }, { event_id: "series-1", exdates_add: iso(at(10)) }]) {
      await expect(confirmed(tool, refused, live)).rejects.toBeInstanceOf(ToolArgumentError);
    }
    expect(editor.edits).toHaveLength(writes);
  });

  /** An occurrence changed on its own (which Calendar gives its series' rule) changes alone through
   * its own id, with a recurrence_id or without: not the series, nor how it repeats. */
  test("an occurrence changed on its own changes alone", async () => {
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", isDetached: true });
    expect((await words(tool.confirmation({ event_id: "series-1/moved", title: "Sync" }, new AbortController().signal, toolSettings)))?.split("\n").slice(3)).toEqual(["Only this occurrence: it was changed on its own", "New title: Sync", "Its attendees are emailed the change."]);
    await confirmed(tool, { event_id: "series-1/moved", title: "Sync" }, live);
    expect(editor.edits.at(-1)).toMatchObject({ id: "series-1/moved", occurrence: null, scope: "thisOnly", changes: { title: "Sync" } });
    const moved = { event_id: "series-1/moved", start_iso: iso(at(15, 0, 1)) };
    expect(await words(tool.confirmation(moved, new AbortController().signal, toolSettings))).not.toMatch(/Every occurrence/);
    await confirmed(tool, moved, live);
    expect(editor.edits.at(-1)).toMatchObject({ scope: "thisOnly", changes: { start: at(15, 0, 1), end: at(15, 30, 1) } });
    await confirmed(tool, { event_id: "series-1/moved", recurrence_id: iso(at(10)), which_ones: "one", title: "Sync" }, live);
    expect(editor.edits.at(-1)).toMatchObject({ scope: "thisOnly" });
    // A change for every one can't be named at it: it would not get the time shown.
    await expect(confirmed(tool, { event_id: "series-1/moved", title: "Sync", which_ones: "every_one" }, live)).rejects.toThrow(/changed on its own, so its event_id names it alone.*one at the series' usual time.*Nothing was changed\./u);
    await expect(confirmed(tool, { event_id: "series-1/moved", title: "Sync", which_ones: "from_a_date_on" }, live)).rejects.toThrow(`open the event on ${LocalDateTime.dayInWords(at(10))}, change it there`);
    await expect(confirmed(tool, { event_id: "series-1/moved", exdates_add: [iso(at(10, 0, 7))] }, live)).rejects.toBeInstanceOf(ToolArgumentError);
    expect(editor.edits).toHaveLength(3);
  });

  /** A series never moves to another day, whatever its rule says; one occurrence does, and every one
   * moves to another time of the same day. */
  test("a series is not moved to another day", async () => {
    const rules: Partial<EventRecurrence>[] = [{}, { days: [] }, { frequency: "DAILY", days: [] }, { days: [], monthDays: [15] }];
    for (const [index, rule] of rules.entries()) {
      const id = `series-${index + 2}`;
      editor.byID.set(id, { ...standup(), id, recurrence: { ...weekly, ...rule } });
      const moved = { event_id: id, recurrence_id: iso(at(10)), which_ones: "every_one", start_iso: iso(at(10, 0, 1)) };
      const settings = await answered(tool, moved);
      await expect(tool.confirmation(moved, live, settings)).rejects.toThrow("I can't change when a series repeats, so nothing was changed.");
      await expect(tool.confirmation({ ...moved, start_iso: undefined, make_all_day: { first_day: iso(at(0, 0, 1), false), last_day: iso(at(0, 0, 1), false) } }, live, settings)).rejects.toThrow("I can't change when a series repeats");
      const sameDay = { ...moved, start_iso: iso(at(16)) };
      await tool.confirmation(sameDay, live, settings);
      await tool.run(sameDay, live);
      expect(editor.edits.at(-1)).toMatchObject({ id, scope: "all", changes: { start: at(16) } });
    }
    expect(editor.edits).toHaveLength(rules.length);
  });

  test("an all-day series is not moved to another day, but can take more days", async () => {
    editor.byID.set("days", { ...standup(), id: "days", start: at(0), end: at(0), occurrence: at(0), isAllDay: true });
    const day = (offset: number) => iso(at(0, 0, offset), false);
    const moved = { event_id: "days", recurrence_id: day(0), which_ones: "every_one", start_iso: day(1) };
    const settings = await answered(tool, moved);
    await expect(tool.confirmation(moved, live, settings)).rejects.toThrow("I can't change when a series repeats");
    const longer = { ...moved, start_iso: undefined, end_iso: day(1) };
    await tool.confirmation(longer, live, settings);
    await tool.run(longer, live);
    expect(editor.edits).toHaveLength(1);
    expect(lastChanges()).toMatchObject({ start: at(0), end: at(0, 0, 1) });
  });

  /** The day a move lands on is counted in the event's own zone, where Calendar counts its rule's
   * days: a move within the Mac's day can cross a day there. */
  test("a series' day is counted in its own zone", async () => {
    // A zone 12 hours off the Mac's (within the zones there are): 11:00 and 13:00 here are on two days there.
    const hours = -at(11).getTimezoneOffset() / 60;
    const offset = hours + 12 <= 14 ? hours + 12 : hours - 12;
    const zone = `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(Math.trunc(offset))}`;
    editor.byID.set("series-1", { ...standup(), start: at(11), end: at(11, 30), occurrence: at(11), timeZone: zone });
    const args = { event_id: "series-1", recurrence_id: iso(at(11)), which_ones: "every_one", start_iso: iso(at(13)) };
    const settings = await answered(tool, args);
    const refusal = "I can't change when a series repeats";
    await expect(tool.confirmation(args, live, settings)).rejects.toThrow(refusal);
    // The same zone as macOS names a zone that is only an offset.
    const fixed = `GMT${offset > 0 ? "+" : "-"}${String(Math.abs(Math.trunc(offset))).padStart(2, "0")}00`;
    editor.byID.set("series-1", { ...standup(), start: at(11), end: at(11, 30), occurrence: at(11), timeZone: fixed });
    await expect(tool.confirmation(args, live, settings)).rejects.toThrow(refusal);
    // Made all day, it has no zone: its day is the one given, which has to be its day there.
    const there = new Date(at(11).getTime() + (offset - hours) * 3_600_000);
    const allDay = (date: Date) => ({ ...args, start_iso: undefined, make_all_day: { first_day: iso(date, false), last_day: iso(date, false) } });
    await expect(tool.confirmation(allDay(new Date(there.getTime() + 24 * 3_600_000)), live, settings)).rejects.toThrow(refusal);
    expect(editor.edits).toEqual([]);
    await tool.confirmation(allDay(there), live, settings);

    editor.byID.set("series-1", { ...standup(), start: at(11), end: at(11, 30), occurrence: at(11), timeZone: null });
    await tool.confirmation(args, live, settings);
    await tool.run(args, live);
    expect(lastChanges()).toMatchObject({ start: at(13) });
  });

  /** Dates are deleted in a call of their own, so their card never hides another change, and a series
   * moved never brings the ones named back. */
  test("deleting dates goes with no other change", async () => {
    for (const other of [{ start_iso: iso(at(11)) }, { title: "Sync" }, { location: "" }, { notes: "Bring the deck" }, { transparency: "free" }, { add_attendees: [{ email: "sam@example.com" }] }, { remove_attendees: [{ email: "alex@example.com" }] }]) {
      await expect(confirmed(tool, { event_id: "series-1", exdates_add: [iso(at(10, 0, 14))], ...other }, live)).rejects.toEqual(
        new ToolArgumentError("exdates_add goes in a call of its own: nothing was changed. Call once for the dates to delete, and once for the other change."),
      );
    }
    expect(editor.edits).toEqual([]);
  });

  /** An event the user was invited to can be changed only by its organizer: refused before the user
   * is asked, so they never confirm a change that can't be made. */
  test("an invitation is refused before it is asked about", async () => {
    editor.byID.set("event-2", { ...event("Review", at(14), at(15)), id: "event-2", organizer: { email: "pat@example.com", name: "Pat" }, attendees: [{ email: "pat@example.com", name: "Pat", status: "accepted" }], isInvitation: true });
    await expect(words(tool.confirmation({ event_id: "event-2", start_iso: iso(at(16)) }, new AbortController().signal, toolSettings))).rejects.toEqual(new EventStoreError("notOrganizer"));
    await expect(confirmed(tool, { event_id: "event-2", title: "Retro" }, live)).rejects.toEqual(new EventStoreError("notOrganizer"));
    expect(editor.edits).toEqual([]);
  });

  /** A call that changes nothing, names no event, or names one there isn't is not asked about and
   * changes nothing. */
  test.each<Record<string, unknown>>([{ event_id: "event-1" }, { title: "Kickoff" }, { event_id: "gone", title: "Kickoff" }, { event_id: "event-1", transparency: "maybe" }, { event_id: "event-1", exdates_add: [] }])(
    "%j is neither asked about nor changed",
    async (args) => {
      await expect(words(tool.confirmation(args, new AbortController().signal, toolSettings))).rejects.toThrow();
      await expect(confirmed(tool, args, live)).rejects.toBeInstanceOf(Error);
      expect(editor.edits).toEqual([]);
    },
  );
});

describe("calendar_event_delete", () => {
  /** The user is asked about the event as it is: every occurrence of a repeating one, its attendees
   * told; an invitation is only removed from their calendar. */
  test("an event is deleted once the user confirms", async () => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("event-2", { ...event("Review", at(14), at(15)), organizer: { email: "pat@example.com", name: "Pat" }, attendees: [{ email: "pat@example.com", name: "Pat" }], isInvitation: true });
    editor.byID.set("event-3", { ...event("Focus", at(16), at(17)), attendees: [] });
    const tool = new CalendarEventDeleteTool(editor);

    const series = { event_id: "series-1", which_ones: "every_one" };
    const settings = await answered(tool, series);
    expect((await words(tool.confirmation(series, live, settings)))?.split("\n")).toEqual([
      "Delete this event?",
      "Team sync",
      `${LocalDateTime.spoken(at(10))} to ${LocalDateTime.spoken(at(10, 30))}`,
      "Every occurrence is deleted, past ones too.",
      "Its attendees are emailed a cancellation.",
    ]);
    expect(await words(tool.confirmation({ event_id: "event-2" }, live, toolSettings))).toContain("You were invited to it: it is removed from your calendar.");
    // As the helper sends one: its own id, and its series' rule.
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", isDetached: true });
    expect((await words(tool.confirmation({ event_id: "series-1/moved" }, live, toolSettings)))?.split("\n").slice(3)).toEqual(["Only this occurrence is deleted: it was changed on its own.", "Its attendees are emailed a cancellation."]);
    expect(await words(tool.confirmation({ event_id: "event-3" }, live, toolSettings))).toBe(`Delete this event?\nFocus\n${LocalDateTime.spoken(at(16))} to ${LocalDateTime.spoken(at(17))}`);
    // Its one attendee its organizer, the user: no one is emailed a cancellation.
    editor.byID.set("solo", { ...standup(), id: "solo", recurrence: null, attendees: [{ email: "Me@Example.com", name: null, status: "accepted" }] });
    expect((await words(tool.confirmation({ event_id: "solo" }, live, toolSettings)))?.split("\n").slice(3)).toEqual([]);
    expect(await confirmed(tool, series, live, settings)).toBe('Deleted "Team sync", every occurrence.');
    expect(await confirmed(tool, { event_id: "event-2" }, live)).toBe('Deleted "Review".');
    expect(await confirmed(tool, { event_id: "series-1/moved" }, live)).toBe('Deleted "Team sync".');
    expect(editor.deleted).toEqual(["series-1", "event-2", "series-1/moved"]);

    await expect(words(tool.confirmation({}, live, toolSettings))).rejects.toThrow();
    await expect(words(tool.confirmation({ event_id: "gone" }, live, toolSettings))).rejects.toThrow();
    await expect(confirmed(tool, { event_id: "gone" }, live)).rejects.toEqual(new EventStoreError("noSuchEvent"));
    expect(editor.deleted).toEqual(["series-1", "event-2", "series-1/moved"]);
  });

  /** One occurrence of a series is deleted by its recurrence_id, without the question; the card shows
   * that day and says the rest stays, and an occurrence changed on its own goes by its own id. */
  test("one occurrence is deleted", async () => {
    const editor = new FakeEditor();
    const later = at(10, 0, 7);
    editor.byID.set("series-1", standup());
    editor.byID.set(`series-1@${later.getTime()}`, { ...standup(), start: later, end: at(10, 30, 7), occurrence: later });
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", isDetached: true });
    editor.byID.set("event-3", { ...event("Focus", at(16), at(17)), id: "event-3", attendees: [] });
    const tool = new CalendarEventDeleteTool(editor);
    const args = { event_id: "series-1", which_ones: "one", recurrence_id: iso(later) };

    expect((await words(tool.confirmation(args, live, toolSettings)))?.split("\n")).toEqual([
      "Delete this occurrence?",
      "Team sync",
      `${LocalDateTime.spoken(later)} to ${LocalDateTime.spoken(at(10, 30, 7))}`,
      "The rest of the series stays.",
      "Its attendees are emailed the change.",
    ]);
    expect(await tool.run(args, live)).toBe(`Deleted from the series "Team sync": ${describeDate(later)}. The rest of the series stays.`);
    const write = { id: "series-1", occurrence: null, scope: "all", changes: { invite: [], uninvite: [], exclude: [later] } };
    expect(editor.checks).toEqual([[write]]);
    expect(editor.edits).toEqual([write]);
    expect(editor.deleted).toEqual([]);

    await expect(tool.confirmation({ event_id: "series-1", which_ones: "one" }, live, toolSettings)).rejects.toThrow("which_ones 'one' needs recurrence_id");
    await expect(tool.confirmation({ event_id: "series-1/moved", which_ones: "every_one" }, live, toolSettings)).rejects.toThrow(/names it alone.*Nothing was deleted\./u);
    await confirmed(tool, { event_id: "series-1/moved", which_ones: "one", recurrence_id: iso(at(10)) });
    await confirmed(tool, { event_id: "event-3", which_ones: "not_said" });
    expect(editor.deleted).toEqual(["series-1/moved", "event-3"]);
    expect(editor.edits).toHaveLength(1);
  });

  /** Read by its series' id and date, an occurrence changed on its own comes with an id of its own
   * (on Linux): that id is deleted, never the series the call named. */
  test("an occurrence changed on its own is deleted by its own id, not its series'", async () => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set(`series-1@${at(10, 0, 7).getTime()}`, { ...standup(), id: "series-1/moved", start: at(15, 0, 7), end: at(15, 30, 7), occurrence: at(10, 0, 7), isDetached: true });
    const tool = new CalendarEventDeleteTool(editor);
    for (const which_ones of ["one", "not_said", undefined]) {
      const args = { event_id: "series-1", which_ones, recurrence_id: iso(at(10, 0, 7)) };
      expect(await words(tool.confirmation(args, live, toolSettings))).toContain("Only this occurrence is deleted");
      await tool.run(args, live);
    }
    expect(editor.checks).toEqual([["series-1/moved"], ["series-1/moved"], ["series-1/moved"]]);
    expect(editor.deleted).toEqual(["series-1/moved", "series-1/moved", "series-1/moved"]);
  });

  /** The card of a whole series shows its first occurrence, whichever one the call names. */
  test("a whole series is shown from its first occurrence", async () => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set(`series-1@${at(10, 0, 7).getTime()}`, { ...standup(), start: at(10, 0, 7), end: at(10, 30, 7), occurrence: at(10, 0, 7) });
    const tool = new CalendarEventDeleteTool(editor);
    const args = { event_id: "series-1", which_ones: "every_one", recurrence_id: iso(at(10, 0, 7)) };
    const settings = await answered(tool, args);
    expect(await words(tool.confirmation(args, live, settings))).toContain(LocalDateTime.spoken(at(10)));
    await tool.run(args, live);
    expect(editor.deleted).toEqual(["series-1"]);
  });

  test("the refusals single-event access adds say what the model can do", () => {
    expect(new EventStoreError("noSuchEvent").message).toContain("Read the calendar again");
    expect(new EventStoreError("noSuchCalendar").message).toContain("calendar_read lists the calendars");
    expect(new EventStoreError("calendarNoInvitations").message).toContain("iCloud, Google or Exchange");
    expect(new EventStoreError("notOrganizer").message).toContain("only the organizer can change it");
  });
});

/** Which occurrences of a repeating event a call means, and the question the user answers before every
 * one is changed or deleted: the same for both tools. */
describe.each(["change", "delete"] as const)("which occurrences a %s means", (action) => {
  let editor: FakeEditor;
  let tool: CalendarEventEditTool | CalendarEventDeleteTool;
  const make = (name: typeof action) => (name === "change" ? new CalendarEventEditTool(editor) : new CalendarEventDeleteTool(editor));
  beforeEach(() => {
    editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("series-2", { ...standup(), id: "series-2" });
    tool = make(action);
  });
  const call = (which_ones: unknown, extra: Record<string, unknown> = {}) => ({ event_id: "series-1", title: "Sync", which_ones, ...extra });
  const ask = (args: Record<string, unknown>, settings: ToolSettings, asked = tool) => asked.confirmation(args, live, settings);
  const done = action === "change" ? "changed" : "deleted";

  /** Whatever the call says, or doesn't, the user is asked before every occurrence; the refusal names
   * the question and says that nothing happened. */
  test.each(["every_one", "not_said", undefined, null, "all", 3])("%j is asked about first", async (which) => {
    await expect(ask(call(which), requestIn({}))).rejects.toThrow(new RegExp(`Reply to the user with this question: "${whichOnes.replace("?", "\\?")}".*Nothing was ${done} yet\\.`, "u"));
    expect(editor.checks).toEqual([]);
  });

  /** An answer needs, in this order: the refusal, a question the model replied with, and a new
   * request. Without one of them the user is asked again. */
  test("only an answer in the chat opens every occurrence", async () => {
    const window = {};
    const earlier = turn("Did you mean the standup?");
    const every = call("every_one");
    // A question from before the refusal is no answer, nor is asking twice in one request.
    await expect(ask(every, requestIn(window, earlier))).rejects.toThrow(whichOnes);
    await expect(ask(every, requestIn(window, earlier))).rejects.toThrow(whichOnes);
    // The model told the user something else, or wrote text into the app that holds a question mark.
    await expect(ask(every, requestIn(window, earlier, turn("I couldn't do it.")))).rejects.toThrow(whichOnes);
    await expect(ask(every, requestIn(window, earlier, turn("I couldn't do it."), turn("Shall we meet?", "compose")))).rejects.toThrow(whichOnes);
    const asked = [earlier, turn("I couldn't do it."), turn("Shall we meet?", "compose"), turn(whichOnes)];
    // The answer leaves it open still: the model says so, and asks again.
    await expect(ask(call("not_said"), requestIn(window, ...asked))).rejects.toThrow(whichOnes);
    await expect(ask(every, requestIn(window, ...asked))).rejects.toThrow(whichOnes);
    await expect(ask(every, requestIn(window, ...asked, turn(whichOnes)))).resolves.toBeTruthy();
    // In another chat window nothing was asked.
    await expect(ask(every, requestIn({}, ...asked, turn(whichOnes)))).rejects.toThrow(whichOnes);
  });

  /** After an answer too, only a call that says so means every one. */
  test.each([undefined, null, "all", 3, "not_said"])("%j after an answer is asked about again", async (which) => {
    const window = {};
    await expect(ask(call("every_one"), requestIn(window))).rejects.toThrow(whichOnes);
    await expect(ask(call(which), requestIn(window, turn(whichOnes)))).rejects.toThrow(whichOnes);
    expect(editor.checks).toEqual([]);
  });

  /** An invitation to one occurrence of someone's series can come without the series, so without its
   * rule: it is one occurrence still. */
  test("an occurrence without its series' rule is one occurrence", async () => {
    editor.byID.set("lone", { ...standup(), id: "lone", isDetached: true, recurrence: null });
    const lone = (which_ones: unknown, extra: Record<string, unknown> = {}) => call(which_ones, { event_id: "lone", ...extra });
    await expect(ask(lone("every_one"), requestIn({}))).rejects.toThrow("so its event_id names it alone");
    await expect(ask(lone("from_a_date_on"), requestIn({}))).rejects.toThrow(`a series from one date on, so nothing was ${done}.`);
    if (action === "change") await expect(ask(lone("one", { recurrence: { frequency: "WEEKLY" } }), requestIn({}))).rejects.toThrow("I can't change when a series repeats");
    expect(editor.checks).toEqual([]);
    const question = await ask(lone("not_said"), requestIn({}));
    expect(question).toMatchObject({ event: { caption: action === "change" ? "Change this occurrence" : "Delete this occurrence" } });
  });

  test.each(["¿Solo esta, o todas?", "只改这一个，还是全部？", "هذا فقط أم الكل؟", "Μόνο αυτό ή όλα;", "Μόνο αυτό ή όλα\u037E", "Միայն այս մեկը, թե՞ բոլորը", "ይህ ብቻ ወይስ ሁሉም፧"])("%s is a question", async (question) => {
    const window = {};
    await expect(ask(call("every_one"), requestIn(window))).rejects.toThrow(whichOnes);
    await expect(ask(call("every_one"), requestIn(window, turn(question)))).resolves.toBeTruthy();
  });

  test("a semicolon is no question in another script", async () => {
    const window = {};
    await expect(ask(call("every_one"), requestIn(window))).rejects.toThrow(whichOnes);
    await expect(ask(call("every_one"), requestIn(window, turn("I couldn't do it; nothing changed.")))).rejects.toThrow(whichOnes);
  });

  /** A card uses the answer up, but not in its own request: the user can answer the card aloud ("yes,
   * but at 4"), and the model calls again. The next request is asked about anew. */
  test("the answer is good for the request that shows the card", async () => {
    const window = {};
    const every = call("every_one");
    await expect(ask(every, requestIn(window))).rejects.toThrow(whichOnes);
    const request = requestIn(window, turn(whichOnes));
    await ask(every, request);
    await expect(ask(call("every_one", { title: "Standup" }), request)).resolves.toBeTruthy();
    const next = requestIn(window, turn(whichOnes), turn("Done. Anything else?"));
    await expect(ask(every, next)).rejects.toThrow(whichOnes);
    // Asked again, a new answer opens it again.
    await expect(ask(every, requestIn(window, ...next.conversation.turns, turn(whichOnes)))).resolves.toBeTruthy();
  });

  /** Asked about nothing yet, the user sees a card for one occurrence, or for dates: that is no answer
   * for every one, in this request or by itself later. The user's own answer still counts then. */
  test("a card for one occurrence is no answer for every one", async () => {
    const ones = [call("one", { recurrence_id: iso(at(10, 0, 7)) }), ...(action === "change" ? [{ event_id: "series-1", exdates_add: [iso(at(10, 0, 7))] }] : [])];
    for (const one of ones) {
      const window = {};
      const request = requestIn(window);
      await expect(ask(call("every_one"), request)).rejects.toThrow(whichOnes);
      await ask(one, request);
      await expect(ask(call("every_one"), request)).rejects.toThrow(whichOnes);
      await ask(one, request);
      await expect(ask(call("every_one"), requestIn(window, turn("Done.")))).rejects.toThrow(whichOnes);
      await ask(one, requestIn(window, turn("Done.")));
      await expect(ask(call("every_one"), requestIn(window, turn("Done."), turn(whichOnes)))).resolves.toBeTruthy();
    }
  });

  /** A call refused before its card leaves the answer standing for the corrected one. */
  test("an answer lasts until a card is shown", async () => {
    const window = {};
    const every = call("every_one");
    await expect(ask(every, requestIn(window))).rejects.toThrow(whichOnes);
    editor.refusesCheck = new EventStoreError("calendarReadOnly");
    await expect(ask(every, requestIn(window, turn(whichOnes)))).rejects.toThrow(new EventStoreError("calendarReadOnly"));
    editor.refusesCheck = null;
    await expect(ask(every, requestIn(window, turn(whichOnes), turn("That didn't work.")))).resolves.toBeTruthy();
  });

  test("an answer about one series doesn't open another", async () => {
    const window = {};
    await expect(ask(call("every_one"), requestIn(window))).rejects.toThrow(whichOnes);
    const request = requestIn(window, turn(whichOnes));
    await expect(ask(call("every_one", { event_id: "series-2" }), request)).rejects.toThrow(whichOnes);
    await ask(call("every_one"), request);
    await expect(ask(call("every_one", { event_id: "series-2" }), request)).rejects.toThrow(whichOnes);
  });

  test("an answer about one action doesn't open the other", async () => {
    const window = {};
    const other = make(action === "change" ? "delete" : "change");
    await expect(ask(call("every_one"), requestIn(window))).rejects.toThrow(whichOnes);
    const request = requestIn(window, turn(whichOnes));
    await expect(ask(call("every_one"), request, other)).rejects.toThrow(whichOnes);
    await ask(call("every_one"), request);
    await expect(ask(call("every_one"), request, other)).rejects.toThrow(whichOnes);
  });

  /** From one date on is refused with the day to open in the calendar app, answered or not; from the
   * first occurrence on is every one, which is asked about. */
  test("a series is not touched from one date on", async () => {
    const window = {};
    const from = call("from_a_date_on", { recurrence_id: iso(at(10, 0, 7)) });
    const verb = action === "change" ? "change" : "delete";
    editor.byID.set(`series-1@${at(10, 0, 7).getTime()}`, { ...standup(), start: at(10, 0, 7), end: at(10, 30, 7), occurrence: at(10, 0, 7) });
    const refusal = `"I can't ${verb} a series from one date on, so nothing was ${done}. You can do it in your calendar app: open the event on ${LocalDateTime.dayInWords(at(10, 0, 7))}, ${verb} it there, and choose to ${verb} the later ones too when it asks."`;
    await expect(ask(from, requestIn(window))).rejects.toThrow(refusal);
    await expect(ask(call("every_one"), requestIn(window))).rejects.toThrow(whichOnes);
    await expect(ask(from, requestIn(window, turn(whichOnes)))).rejects.toThrow(refusal);
    await expect(ask(call("from_a_date_on"), requestIn(window, turn(whichOnes)))).rejects.toThrow("open the event on <the date they named>");

    // The first occurrence, moved to another day on its own, is not every one, and the calendar shows it there.
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", start: at(15, 0, 1), end: at(15, 30, 1), isDetached: true });
    for (const named of [{}, { recurrence_id: iso(at(10)) }]) {
      await expect(ask(call("from_a_date_on", { event_id: "series-1/moved", ...named }), requestIn({}))).rejects.toThrow(`open the event on ${LocalDateTime.dayInWords(at(15, 0, 1))}, ${verb} it there`);
    }

    const first = call("from_a_date_on", { recurrence_id: iso(at(10)) });
    await expect(ask(first, requestIn({}))).rejects.toThrow(whichOnes);
    await expect(ask(first, requestIn(window, turn(whichOnes)))).resolves.toBeTruthy();
    expect(editor.checks).toHaveLength(1);
  });

  test("one occurrence needs its recurrence_id and no question", async () => {
    await expect(ask(call("one"), requestIn({}))).rejects.toThrow("which_ones 'one' needs recurrence_id");
    await expect(ask(call("one", { recurrence_id: iso(at(10)) }), requestIn({}))).resolves.toBeTruthy();
  });
});

/** The card a calendar question draws in place of its words: what the user confirms by click. */
describe("a question's card", () => {
  /** `hour` on a day certainly in this year, `dayOffset` days on: a card leaves this year's year out,
   * and a week ahead is next year in late December. */
  const inThisYear = (hour: number, dayOffset = 0) => new Date(new Date().getFullYear(), 5, 10 + dayOffset, hour);
  const line = (icon: EventQuestion["lines"][number]["icon"], text: string, tone: EventQuestion["lines"][number]["tone"] = "plain", detail: string | null = null) => ({ icon, text, detail, tone });

  /** A new event's card: its page and time, then everything it is added with, a person with their
   * address, and that they are emailed. */
  test("a new event shows every field it is added with", async () => {
    const tool = new CalendarEventCreateTool(editableStore(new FakeEditor()));
    const end = new Date(at(10).getTime() + toolSettings.eventDuration * 60_000);
    const args = {
      title: "Design review",
      start_iso: iso(at(10)),
      calendar_id: "calendar-work",
      recurrence: { freq: "WEEKLY", byDay: ["TU"] },
      location: "Room 5",
      transparency: "free",
      notes: "Bring the deck",
      attendees: [{ email: "alex@example.com", name: "Alex Kim" }, { email: "sam@example.com" }],
    };
    expect(await card(tool.confirmation(args, new AbortController().signal, toolSettings))).toEqual({
      action: "add",
      caption: "New event",
      ...LocalDateTime.page(at(10)),
      title: "Design review",
      newTitle: null,
      time: LocalDateTime.timeRange(at(10), end, false),
      newTime: null,
      lines: [
        line("calendar", "Work", "plain", "iCloud"),
        line("repeat", "Every week on Tuesday"),
        line("location", "Room 5"),
        line("availability", "Shown as free"),
        line("notes", "Bring the deck"),
        line("person", "Alex Kim", "plain", "alex@example.com"),
        line("person", "sam@example.com"),
        line("mail", "Invitations are emailed.", "note"),
      ],
    });
    // No one invited, no one emailed; an event over several days names them.
    const trip = await card(tool.confirmation({ title: "Trip", start_iso: iso(at(0), false), end_iso: iso(at(0, 0, 2), false) }, new AbortController().signal, toolSettings));
    expect(trip).toMatchObject({ ...LocalDateTime.page(at(0)), time: `All day, ${LocalDateTime.dayRange(at(0), at(0, 0, 2))}`, lines: [] });
    expect((await card(tool.confirmation({ title: "Focus", start_iso: iso(inThisYear(0), false) }, new AbortController().signal, toolSettings))).time).toBe("All day");
    // Without single-event access the calendar is the one the store writes to.
    const destination = new CalendarEventCreateTool(Object.assign(new FakeEventStore(), { calendarWriteDestination: "TabMail Voice calendar" }));
    expect((await card(destination.confirmation({ title: "Focus", start_iso: iso(at(10)) }, new AbortController().signal, toolSettings))).lines).toEqual([line("calendar", "TabMail Voice calendar")]);
  });

  /** A change's card: which occurrences in its caption, the old title and time struck out by the
   * new, what it adds in the accent and what it removes struck out, and who is emailed. */
  test("a change shows what it changes", async () => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("event-1", { ...event("Launch review", at(10), at(10, 30), { location: "Room 4" }), id: "event-1", attendees: [], organizer: null, recurrence: null });
    const tool = new CalendarEventEditTool(editor);

    const moved = await card(tool.confirmation({ event_id: "series-1", which_ones: "one", recurrence_id: iso(at(10)), title: "Kickoff", start_iso: iso(at(15)), location: "Room 5", add_attendees: [{ email: "pat@example.com", name: "Pat Doe" }], remove_attendees: [{ email: "alex@example.com" }] }, new AbortController().signal, toolSettings));
    expect(moved).toEqual({
      action: "change",
      caption: "Change this occurrence",
      ...LocalDateTime.page(at(10)),
      title: "Team sync",
      newTitle: "Kickoff",
      time: LocalDateTime.timeRange(at(10), at(10, 30), false),
      newTime: LocalDateTime.timeRange(at(15), at(15, 30), false),
      lines: [
        line("location", "Room 5", "added"),
        line("person", "Pat Doe", "added", "pat@example.com"),
        line("person", "alex@example.com", "removed"),
        line("mail", "Invitations are emailed.", "note"),
        line("mail", "Those removed are emailed that they are no longer invited.", "note"),
        line("mail", "Its attendees are emailed the change.", "note"),
      ],
    });
    // Moved to another day, the new time names its days; a location removed is struck out, notes
    // that were never there are said to go.
    const single = await card(tool.confirmation({ event_id: "event-1", start_iso: iso(at(9, 0, 2)), location: "", notes: "" }, new AbortController().signal, toolSettings));
    expect(single).toMatchObject({ caption: "Change event", newTitle: null, newTime: LocalDateTime.timeRange(at(9, 0, 2), at(9, 30, 2), true) });
    expect(single.lines).toEqual([line("location", "Room 4", "removed"), line("notes", "Remove the notes", "note")]);
    // The whole series, moved together: past ones too, and those deleted come back.
    const every = { event_id: "series-1", which_ones: "every_one", recurrence_id: iso(at(10)), start_iso: iso(at(11)), transparency: "free" };
    const series = await card(tool.confirmation(every, live, await answered(tool, every)));
    expect(series.caption).toBe("Change every occurrence, past ones too");
    expect(series.lines.slice(0, 2)).toEqual([line("repeat", "Every occurrence moves by as much, and any deleted from the series come back.", "note"), line("availability", "Shown as free", "added")]);
    // Not moved, nothing comes back.
    const free = { event_id: "series-1", which_ones: "every_one", transparency: "free" };
    expect((await card(tool.confirmation(free, live, await answered(tool, free)))).lines[0]).toEqual(line("availability", "Shown as free", "added"));
    // Dates deleted: a deletion's card, one date on its page, several each struck out.
    const dropped = [at(10, 0, 7), at(10, 0, 14)];
    const note = line("repeat", "The rest of the series stays.", "note");
    const told = line("mail", "Its attendees are emailed the change.", "note");
    expect(await card(tool.confirmation({ event_id: "series-1", exdates_add: dropped.slice(0, 1).map((date) => iso(date)) }, live, toolSettings))).toMatchObject({ action: "delete", caption: "Delete this occurrence", lines: [note, told] });
    expect(await card(tool.confirmation({ event_id: "series-1", exdates_add: dropped.map((date) => iso(date)) }, live, toolSettings))).toMatchObject({
      action: "delete",
      caption: "Delete these occurrences",
      lines: [...dropped.map((date) => line("deleted", LocalDateTime.shortDay(date, true), "removed")), note, told],
    });
    // An occurrence changed on its own changes alone.
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", isDetached: true, attendees: [] });
    expect((await card(tool.confirmation({ event_id: "series-1/moved", title: "Sync" }, new AbortController().signal, toolSettings))).caption).toBe("Change this occurrence");
    // Made all day, the new time is the day; an all-day event given a time shows the time, and moved
    // to another day names that day beside the old one's page.
    editor.byID.set("planning", { ...event("Planning", inThisYear(10), inThisYear(11)), id: "planning", attendees: [], organizer: null, recurrence: null });
    expect((await card(tool.confirmation({ event_id: "planning", make_all_day: { first_day: iso(inThisYear(0), false), last_day: iso(inThisYear(0), false) } }, new AbortController().signal, toolSettings))).newTime).toBe("All day");
    editor.byID.set("holiday", { ...event("Holiday", inThisYear(0), inThisYear(0), { allDay: true }), id: "holiday", attendees: [], organizer: null, recurrence: null });
    expect((await card(tool.confirmation({ event_id: "holiday", make_timed: { start_iso: iso(inThisYear(9)), end_iso: iso(inThisYear(10)) } }, new AbortController().signal, toolSettings))).newTime).toBe(LocalDateTime.timeRange(inThisYear(9), inThisYear(10), false));
    // Notes given are shown in the accent, notes cleared are struck out, and each is what is written.
    editor.byID.set("briefing", { ...event("Briefing", at(9), at(10)), id: "briefing", notes: "Old agenda", attendees: [], organizer: null, recurrence: null });
    expect((await card(tool.confirmation({ event_id: "planning", notes: "Bring the deck" }, new AbortController().signal, toolSettings))).lines).toEqual([line("notes", "Bring the deck", "added")]);
    expect((await card(tool.confirmation({ event_id: "briefing", notes: "" }, new AbortController().signal, toolSettings))).lines).toEqual([line("notes", "Old agenda", "removed")]);
    await confirmed(tool, { event_id: "planning", notes: "Bring the deck" }, live);
    await confirmed(tool, { event_id: "briefing", notes: "" }, live);
    expect(editor.edits.map((edit) => [edit.id, edit.changes.notes])).toEqual([["planning", "Bring the deck"], ["briefing", ""]]);
    const movedDay = await card(tool.confirmation({ event_id: "holiday", start_iso: iso(inThisYear(0, 3), false) }, new AbortController().signal, toolSettings));
    expect(movedDay).toMatchObject({ ...LocalDateTime.page(inThisYear(0)), time: "All day", newTime: `All day, ${LocalDateTime.dayRange(inThisYear(0, 3), inThisYear(0, 3))}` });
  });

  /** The page has no year, so a day outside this year is named with its year wherever the card shows
   * one, and a day in this year is not: a wrong year is seen before the user confirms by click. */
  test("a day outside this year is named with its year", async () => {
    const thisYear = new Date().getFullYear();
    const yearText = (year: number) => String(year);
    const nextYear = new Date(thisYear + 1, 0, 5, 10);
    const lastYear = new Date(thisYear - 1, 5, 1, 9);
    const create = new CalendarEventCreateTool(editableStore(new FakeEditor()));

    expect((await card(create.confirmation({ title: "Kickoff", start_iso: iso(nextYear) }, new AbortController().signal, toolSettings))).time).toContain(yearText(thisYear + 1));
    expect((await card(create.confirmation({ title: "Holiday", start_iso: iso(nextYear, false) }, new AbortController().signal, toolSettings))).time).toContain(yearText(thisYear + 1));
    expect((await card(create.confirmation({ title: "Kickoff", start_iso: iso(inThisYear(10)) }, new AbortController().signal, toolSettings))).time).not.toContain(yearText(thisYear));
    expect((await card(create.confirmation({ title: "Holiday", start_iso: iso(inThisYear(0), false) }, new AbortController().signal, toolSettings))).time).toBe("All day");
    // Past midnight, the time names both days, still without this year.
    const overnight = (await card(create.confirmation({ title: "Night shift", start_iso: iso(inThisYear(23)), end_iso: iso(inThisYear(1, 1)) }, new AbortController().signal, toolSettings))).time;
    expect(overnight).toContain("Jun 10");
    expect(overnight).toContain("Jun 11");
    expect(overnight).not.toContain(yearText(thisYear));

    const editor = new FakeEditor();
    editor.byID.set("old-series", { ...standup(), id: "old-series", start: lastYear, end: new Date(lastYear.getTime() + 30 * 60 * 1000) });
    const edit = new CalendarEventEditTool(editor);
    const changed = await card(edit.confirmation({ event_id: "old-series", exdates_add: [iso(lastYear), iso(nextYear)] }, new AbortController().signal, toolSettings));
    expect(changed.time).toContain(yearText(thisYear - 1));
    expect(changed.lines.filter((line) => line.icon === "deleted").at(1)?.text).toContain(yearText(thisYear + 1));
  });

  /** A deletion's card: every occurrence, or the one changed on its own, and who is told. It does not
   * restate a stored rule, which Calendar can hold in forms a summary would misread (the last weekday
   * of the month as every weekday): its caption says every occurrence goes. */
  test("a deletion shows what goes and who is told", async () => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("series-1/moved", { ...standup(), id: "series-1/moved", isDetached: true });
    editor.byID.set("event-2", { ...event("Review", at(14), at(15)), organizer: { email: "pat@example.com", name: "Pat" }, attendees: [{ email: "pat@example.com", name: "Pat" }], isInvitation: true });
    const tool = new CalendarEventDeleteTool(editor);

    const every = (id: string) => ({ event_id: id, which_ones: "every_one" });
    expect(await card(tool.confirmation(every("series-1"), live, await answered(tool, every("series-1"))))).toEqual({
      action: "delete",
      caption: "Delete every occurrence, past ones too",
      ...LocalDateTime.page(at(10)),
      title: "Team sync",
      newTitle: null,
      time: LocalDateTime.timeRange(at(10), at(10, 30), false),
      newTime: null,
      lines: [line("mail", "Its attendees are emailed a cancellation.", "note")],
    });
    const lastWorkday: EventRecurrence = { ...weekly, frequency: "MONTHLY", days: [2, 3, 4, 5, 6].map((weekday) => ({ weekday, week: 0 })), positions: [-1] };
    editor.byID.set("month-end", { ...standup(), id: "month-end", recurrence: lastWorkday, attendees: [] });
    expect(await card(tool.confirmation(every("month-end"), live, await answered(tool, every("month-end"))))).toMatchObject({ caption: "Delete every occurrence, past ones too", lines: [] });
    expect(await card(tool.confirmation({ event_id: "series-1/moved" }, live, toolSettings))).toMatchObject({ caption: "Delete this occurrence", lines: [line("mail", "Its attendees are emailed a cancellation.", "note")] });
    expect(await card(tool.confirmation({ event_id: "event-2" }, live, toolSettings))).toMatchObject({ caption: "Delete event", lines: [line("mail", "You were invited to it: it is removed from your calendar.", "note")] });
  });
});

/** Nothing is written that the user wasn't asked about: a read failing while the question is made
 * (the helper exited, a request timed out) fails the call, which the controller reports without
 * running the tool, though the same read would succeed when run. */
describe("a write is never made unasked", () => {
  const cases: [string, (editor: FakeEditor, store: FakeEventStore) => { tool: CalendarEventCreateTool | CalendarEventEditTool | CalendarEventDeleteTool; args: Record<string, unknown>; written: () => unknown[] }][] = [
    ["create", (_editor, store) => ({ tool: new CalendarEventCreateTool(store), args: { title: "Planning", start_iso: iso(at(10)), calendar_id: "calendar-work" }, written: () => store.added })],
    ["edit", (editor) => ({ tool: new CalendarEventEditTool(editor), args: { event_id: "series-1", which_ones: "one", recurrence_id: iso(at(10)), title: "Sync" }, written: () => editor.edits })],
    ["delete", (editor) => ({ tool: new CalendarEventDeleteTool(editor), args: { event_id: "event-1" }, written: () => editor.deleted })],
    ["delete one occurrence", (editor) => ({ tool: new CalendarEventDeleteTool(editor), args: { event_id: "series-1", which_ones: "one", recurrence_id: iso(at(10)) }, written: () => editor.edits })],
  ];

  test.each(cases)("a failed read fails %s's question, and the next one asks", async (_name, make) => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("event-1", { ...standup(), id: "event-1", recurrence: null });
    const store = editableStore(editor);
    const { tool, args, written } = make(editor, store);
    editor.failNext = new Error("voice-macos exited");

    await expect(words(tool.confirmation(args, new AbortController().signal, toolSettings))).rejects.toThrow("voice-macos exited");
    expect(written()).toEqual([]);
    expect(await words(tool.confirmation(args, new AbortController().signal, toolSettings))).toEqual(expect.any(String));
  });

  /** A write runs once for each question the user confirmed, and is never planned again: unasked or
   * canceled it changes nothing, and the event isn't read when it runs. */
  test.each(cases.slice(1))("%s runs only what the user confirmed", async (_name, make) => {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("event-1", { ...standup(), id: "event-1", recurrence: null });
    const { tool, args, written } = make(editor, editableStore(editor));
    const request = new AbortController();

    await expect(tool.run(args, live, toolSettings)).rejects.toThrow("needs a new confirmation");
    expect(editor.reads).toEqual([]);
    await words(tool.confirmation(args, new AbortController().signal, toolSettings));
    request.abort();
    await expect(tool.run(args, request.signal, toolSettings)).rejects.toBeInstanceOf(CancellationError);
    await expect(tool.run(args, live, toolSettings)).rejects.toThrow("needs a new confirmation");
    expect(written()).toEqual([]);

    await words(tool.confirmation(args, new AbortController().signal, toolSettings));
    const reads = editor.reads.length;
    await tool.run(args, live, toolSettings);
    expect(written()).toHaveLength(1);
    expect(editor.reads).toHaveLength(reads);
    await expect(tool.run(args, live, toolSettings)).rejects.toThrow("needs a new confirmation");
    expect(written()).toHaveLength(1);
  });
});

/** The user is never asked to confirm what the calendar would refuse: the store is asked first, with
 * what the write will send, and its refusal is what the model reads (voice #424, #440). */
describe("a refused write is never asked about", () => {
  type Write = { tool: CalendarEventCreateTool | CalendarEventEditTool | CalendarEventDeleteTool; args: Record<string, unknown>; written: () => unknown[] };
  const writes: Record<"create" | "edit" | "delete", (editor: FakeEditor, store: FakeEventStore) => Write> = {
    create: (_editor, store) => ({
      tool: new CalendarEventCreateTool(store),
      args: { title: "Planning", start_iso: iso(at(10)), calendar_id: "calendar-work", attendees: [{ email: "sam@example.com" }], recurrence: { freq: "DAILY", count: 3 } },
      written: () => store.added,
    }),
    edit: (editor) => ({
      tool: new CalendarEventEditTool(editor),
      args: { event_id: "series-1", recurrence_id: iso(at(9)), which_ones: "one", title: "Sync", add_attendees: [{ email: "sam@example.com" }] },
      written: () => editor.edits,
    }),
    delete: (editor) => ({ tool: new CalendarEventDeleteTool(editor), args: { event_id: "event-1" }, written: () => editor.deleted }),
  };
  function made(name: keyof typeof writes): Write & { editor: FakeEditor; store: FakeEventStore } {
    const editor = new FakeEditor();
    editor.byID.set("series-1", standup());
    editor.byID.set("event-1", { ...standup(), id: "event-1", recurrence: null });
    const store = editableStore(editor);
    return { ...writes[name](editor, store), editor, store };
  }

  test.each([
    ["create", "calendarReadOnly"],
    ["create", "noSuchCalendar"],
    ["create", "noDefaultCalendar"],
    ["create", "calendarNoInvitations"],
    ["create", "invitationsUnavailable"],
    ["create", "calendarNoAccess"],
    ["edit", "calendarReadOnly"],
    ["edit", "invitationsUnavailable"],
    ["edit", "calendarNoInvitations"],
    ["edit", "unsupportedRecurrence"],
    ["edit", "noSuchEvent"],
    ["delete", "calendarReadOnly"],
    ["delete", "unsupportedRecurrence"],
  ] as const)("%s refused as %s shows no card and writes nothing", async (name, kind) => {
    const { tool, args, written, editor } = made(name);
    editor.refusesCheck = new EventStoreError(kind);

    await expect(tool.confirmation(args, live, toolSettings)).rejects.toThrow(new EventStoreError(kind));

    expect(editor.checks).toHaveLength(1);
    // An edit or a deletion never asked about has nothing to run, whatever calls it.
    if (name !== "create") await expect(tool.run(args, live, toolSettings)).rejects.toThrow("needs a new confirmation");
    expect(written()).toEqual([]);
  });

  /** The calendars listed are those that can be written to, so a read-only one is not among them: it
   * is said to be read-only, never not to exist. */
  test("a read-only calendar named for a new event is refused as read-only", async () => {
    const { tool, args, editor } = made("create");
    editor.calendarList = [];
    editor.refusesCheck = new EventStoreError("calendarReadOnly");
    await expect(tool.confirmation(args, live, toolSettings)).rejects.toThrow("read-only");
  });

  test.each(["create", "edit", "delete"] as const)("%s is checked as it is then written", async (name) => {
    const { tool, args, written, editor } = made(name);
    await tool.confirmation(args, live, toolSettings);
    expect(editor.checks).toHaveLength(1);
    expect(written()).toEqual([]);

    await tool.run(args, live, toolSettings);

    expect(written()).toHaveLength(1);
    expect(editor.checks).toEqual([[written()[0]]]);
  });

  /** An event with nothing but the base fields can still have no calendar to go in. */
  test("an event for the default calendar is checked too", async () => {
    const { tool, editor } = made("create");
    editor.refusesCheck = new EventStoreError("noDefaultCalendar");
    await expect(tool.confirmation({ title: "Planning", start_iso: iso(at(10)) }, live, toolSettings)).rejects.toThrow(new EventStoreError("noDefaultCalendar"));
  });

  /** The calendar can change while the card is open: the write's own refusal is still what the model reads. */
  test.each(["create", "edit", "delete"] as const)("%s refused after the card says why", async (name) => {
    const { tool, args, written, editor, store } = made(name);
    await tool.confirmation(args, live, toolSettings);
    const refusal = new EventStoreError("calendarReadOnly");
    editor.refusesWrite = refusal;
    store.failure = refusal;
    await expect(tool.run(args, live, toolSettings)).rejects.toBe(refusal);
    expect(written()).toEqual([]);
  });
});

/** A rule read from Calendar is given to the model in full: its end, and the occurrences it selects
 * in each period ("the last weekday"), never a broader rule. */
test("a rule read from Calendar is described in full", async () => {
  const editor = new FakeEditor();
  const store = editableStore(editor);
  const until = new Date(at(23, 30, 60).getTime() + 45 * 1_000);
  const lastWeekday: EventRecurrence = { ...weekly, frequency: "MONTHLY", days: [2, 3, 4, 5, 6].map((weekday) => ({ weekday, week: 0 })), positions: [-1], until };
  store.storedEvents = [
    { ...standup(), recurrence: lastWeekday },
    { ...standup(), id: "series-2", recurrence: { ...weekly, frequency: "YEARLY", days: [], yearWeeks: [20], yearDays: [100] } },
    { ...standup(), id: "series-3", recurrence: { ...weekly, frequency: "YEARLY", days: [], monthDays: [15, -1], months: [3, 9] } },
  ];

  const lines = (await new CalendarReadTool(store, () => at(8)).run({})).split("\n");

  expect(lines[1]).toContain(`repeats FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;UNTIL=${LocalDateTime.iso(until)}`);
  expect(lines[2]).toContain("repeats FREQ=YEARLY;BYWEEKNO=20;BYYEARDAY=100");
  expect(lines[3]).toContain("repeats FREQ=YEARLY;BYMONTHDAY=15,-1;BYMONTH=3,9");
});

// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as config from "../config.js";
import { log } from "../log.js";
import { unsavedBecauseOf } from "../ui/fileProblems.js";
import { normalizeUnicode } from "./patchApplier.js";
import type { KnowledgeCapture, UserPrompts } from "./prompts.js";
import type { PrivacyToolLoop } from "../privacyFilter/loop.js";
import { decodedText, type PrivacyValue, storedArgument } from "../privacyFilter/storedText.js";

type StoredValues = readonly PrivacyValue[];

/** What a call would do: the change the user is asked about and the write behind it, or what the model reads when there is
 * nothing to save (`why`, for the log). */
type Change = { question: string; save: () => unknown } | { why: string; answer: unknown };

/** A statement as one line: a statement is one bullet, so a line break in it never becomes another edit. */
function oneLine(text: string): string {
  return normalizeUnicode(text)
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");
}

/** A statement as a bullet's text, as Thunderbird's `patchApplier.js` writes it: without a leading
 * "- ", with a period after it if it has none. */
function bulletText(statement: string): string {
  const text = statement.startsWith("- ") ? statement.substring(2).trim() : statement.trim();
  return text.endsWith(".") ? text : `${text}.`;
}

/** A bullet as Thunderbird's `kb_del` compares it: its "- " line made plain, in lower case, without a
 * final period. */
function deletionKey(text: string): string {
  return normalizeUnicode(`- ${text}`).trim().toLowerCase().replace(/\.$/, "");
}

/**
 * The agent loop's knowledge-base tools, run on this computer (ADR-DESK-063): `kb_add` keeps a
 * statement the user asked to be remembered, pinned, and `kb_del` removes one. A port of Thunderbird's
 * tools of the same names: the same argument, matching, results and errors, each result the JSON of
 * what the tool answers. The user is asked first (`question`), as for every tool that saves something.
 * `kb_del` removes only a bullet the request saw (`captured`, taken at key-down, DS-CAPTURE) or one
 * its own `kb_add` made, never one that arrived since. Neither writes once something was saved from
 * Settings, or the account changed, since key-down (root ADR-035): the model is told it wasn't saved.
 * A bullet is stored AI text: `kb_add` stores the model's own form of the statement, its ids in place, with their
 * entries (`storedArgument`); `kb_del` matches each bullet decoded, as the user and the model read it (TB's tools).
 */
export class KBTools {
  /** The tools' names, as the loop offers them. */
  static readonly names: readonly string[] = [config.kbAddTool, config.kbDelTool];

  constructor(
    private readonly prompts: UserPrompts,
    private readonly captured: KnowledgeCapture,
  ) {}

  /** What the chat window asks before `run` with the same arguments saves anything: the line as it is stored, not the
   * model's wording of it. Null when `run` would save nothing. */
  question(name: string, args: Record<string, unknown>, forwarded?: Record<string, unknown>, privacy?: Pick<PrivacyToolLoop, "values">): string | null {
    const change = this.change(name, args, forwarded, privacy);
    return "question" in change ? change.question : null;
  }

  /** Runs the tool `name` with `args` (the call's parsed arguments, restored), once the user has confirmed its `question`,
   * and returns what the model reads. `forwarded` is the call's model-form arguments when the privacy filter restored it,
   * and `privacy` its chain. */
  run(name: string, args: Record<string, unknown>, forwarded?: Record<string, unknown>, privacy?: Pick<PrivacyToolLoop, "values">): string {
    const change = this.change(name, args, forwarded, privacy);
    if ("question" in change) return JSON.stringify(change.save());
    log.debug(`KBTools: ${name} ${change.why}`);
    return JSON.stringify(change.answer);
  }

  private change(name: string, args: Record<string, unknown>, forwarded?: Record<string, unknown>, privacy?: Pick<PrivacyToolLoop, "values">): Change {
    const statement = oneLine(typeof args.statement === "string" ? args.statement : "");
    if (statement === "") return { why: "called without a statement", answer: { error: "missing statement" } };
    if (!this.prompts.isCurrent(this.captured)) return { why: "not saved: the knowledge base or the account changed since key-down", answer: { error: config.kbChangedSinceRequest } };
    if (name !== config.kbAddTool) return this.removal(statement);
    const stored = storedArgument(forwarded, privacy, "statement", statement);
    return this.addition(oneLine(stored.text), stored.values);
  }

  private addition(statement: string, values: StoredValues): Change {
    // Pinned: the user asked for it, so the knowledge-base refine Thunderbird and iOS run never edits or removes it.
    const text = bulletText(statement.startsWith("[Pinned]") ? statement : `[Pinned] ${statement}`);
    // A statement the knowledge base shows already, whatever its case, is not added again, as
    // Thunderbird's patch applier decides (writer policy; a bullet's identity stays exact, R25). Only
    // what it shows: a bullet in a section this version doesn't show never blocks an add.
    const wanted = `- ${text}`.toLowerCase();
    const shown = this.prompts.shown("kb", "");
    if (shown.some((bullet) => normalizeUnicode(`- ${bullet.stored}`).toLowerCase() === wanted)) return { why: "unchanged", answer: "No change (duplicate or unchanged)." };
    return {
      question: `Add this to your knowledge base?\n${decodedText(text, values)}`,
      save: () => {
        const { outcome } = this.prompts.addKnowledge(text, values);
        log.debug(`KBTools: ${config.kbAddTool} ${outcome}`);
        if (outcome === "unsaved") return { error: this.unsaved() };
        // What it added is the request's own, for a `kb_del` after it.
        this.captured.bullets?.push(...(this.prompts.captureKnowledgeBase().bullets ?? []).filter((bullet) => bullet.text === text));
        return "Added to knowledge base.";
      },
    };
  }

  private removal(statement: string): Change {
    if (this.prompts.knowledgeBase === "") return { why: "on an empty knowledge base", answer: { error: "knowledge base is empty" } };
    // R22: the request's read was refused while the knowledge base's upgrade was unsaved.
    const captured = this.captured.bullets;
    if (captured === null) return { why: "not saved: an earlier change is unsaved", answer: { error: this.unsaved() } };
    const wanted = deletionKey(bulletText(statement));
    // Matched decoded: `statement` is the model's words restored, and a bullet keeps its ids.
    const match = captured.find((bullet) => bullet.section === "" && deletionKey(decodedText(bullet.text, bullet.values ?? [])) === wanted);
    if (match === undefined) return { why: "found nothing", answer: { error: "failed to delete from knowledge base (statement not found)" } };
    if (!this.prompts.shown("kb", "").some((bullet) => bullet.stored === match.text)) return { why: "unchanged", answer: { error: "statement not found in knowledge base" } };
    return {
      question: `Remove this from your knowledge base?\n${decodedText(match.text, match.values ?? [])}`,
      save: () => {
        const { outcome } = this.prompts.removeKnowledge(captured, { section: "", text: match.text });
        log.debug(`KBTools: ${config.kbDelTool} ${outcome}`);
        if (outcome === "unsaved") return { error: this.unsaved() };
        return outcome === "unchanged" ? { error: "statement not found in knowledge base" } : "Removed from knowledge base.";
      },
    };
  }

  /** A knowledge base that couldn't be saved: how to fix its file when it couldn't be read, for the
   * model to tell the user. */
  private unsaved(): string {
    return this.prompts.fileProblem === undefined ? "failed to persist knowledge base" : unsavedBecauseOf("knowledgeBase");
  }
}

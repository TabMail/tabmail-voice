// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { type BrowserWindow, screen } from "electron";
import * as config from "../core/config.js";
import { isResting, type Phase } from "../core/dictation/controller.js";
import { bubblesFitUnder, chatSide, chatWindowFrame, draggedChat, opensUpward, overlayOrigin, type Point, pillPosition, type Rect } from "../core/ui/overlayGeometry.js";
import type { ChatPlacement, OverlayState } from "../shared/ipc.js";

/** Presentation operations used by the shared placement controller. A platform may present the
 * same renderer through a native window without duplicating caret or chat placement logic. */
export type OverlaySurface = Pick<BrowserWindow,
  "hide" | "isVisible" | "setBounds" | "getBounds" | "setOpacity" | "setIgnoreMouseEvents" | "showInactive" | "isDestroyed"
>;

/** How the overlay, at the chat window's tallest size while it shows, takes clicks on the chat (and,
 * while they show, on the note for a text not pasted and on a tip by the pill): only over it, by the page saying when the
 * pointer is over it (`pointerOver`), where the window can let clicks through while still passing the
 * pointer's moves to the page (macOS, Windows); or over its whole frame while one shows, where it
 * can't (Linux). There the app, an X11 client, never learns where the pointer is over a Wayland
 * window, so it can't look either; and cutting the window to the chat's shape (`setShape`) crashed
 * Xwayland on Ubuntu, and every X11 window with it, the app among them (2026-10-09). */
export type ChatHitTest = "pointer" | "frame";

/**
 * Shows the overlay window, anchored at the text cursor, as the dictation goes: hidden while the
 * hold is arming, shown from listening on at the caret the hold's capture found (`caret`), or the
 * fallback position without one, and hidden once the exit animation has played. It looks nothing
 * up: the hold stays arming for it until its place is known (`TargetWindows`). While the chat
 * window is open the overlay grows to show it over the pill, which stays where it was, and takes the
 * mouse over it. The window never takes focus, so the target field keeps it and receives the paste.
 */
export class OverlayWindowController {
  private anchor: Rect | null = null;
  private standalone: { pill: Point; placement: NonNullable<OverlayState["overlayPlacement"]> } | null = null;

  get overlayPlacement(): OverlayState["overlayPlacement"] { return this.standalone?.placement; }
  private requestedChat = false;
  private requestedPill = false;
  /** A hold is under way: from its arming to the next idle. Only its caret places the overlay; the
   * last hold's caret is no place for a message shown without one (a failure before any hold). */
  private holding = false;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  /** The overlay last opened above the caret's line (`opensUpward`), which the view places its tip
   * by (`tipGoesAbove`). */
  private placedUpward = false;
  /** A row of agent mode's bubbles fit under the pill where it was last placed (`bubblesFitUnder`). */
  private placedBubblesFitUnder = true;
  /** Where the chat window opened, while it shows: by the pill (its top edge's center), which stays
   * there for follow-ups, its bubbles under it or over it as they were, on the side of them with room
   * (`chatSide`). */
  private chat: { pill: Point; workArea: Rect; side: { below: boolean; maxHeight: number }; bubblesUnder: boolean; pillOffset: number | null } | null = null;
  /** Once dragged (`pillOffset` above), the pill is that far from the window's left edge, and they move
   * as one. Where they were as the drag under way started. */
  private chatDragFrom: { pill: Point; pillOffset: number } | null = null;
  /** The chat window opened and its page hasn't measured it yet: the overlay is transparent meanwhile,
   * so the page's last layout never shows in the chat's frame (the pill a frame away from where it is).
   * Linux has no window opacity (Electron: `setOpacity` "does nothing"); the page's own redraw does it. */
  private chatUnmeasured = false;
  /** The chat window closed and the overlay stays up, transparent and click-through, until it is
   * hidden or shown again: hidden at once, its last frame would still be the chat, which would then
   * show for a moment as the overlay next did (owner, 2026-10-04: "the previous answer briefly
   * blinks"). Meanwhile the page draws it closed (on Linux, with no window opacity, only that). */
  private chatClosing = false;
  /** The chat window closed and its page shrinks it into its pill (`chatCloseDurationSeconds`): the
   * overlay keeps the chat's frame, letting clicks through, until it has, then follows `phase`. */
  private chatShrinkTimer: ReturnType<typeof setTimeout> | null = null;
  /** The overlay's latest showing afresh, which the page says it has drawn (`drawn`), and whether it
   * is still waiting for that. A window shown again keeps its last frame until its page draws the
   * next one, so a showing waits, transparent, until then: the overlay hidden after an answer showed
   * that answer for a moment as the next hold's pill appeared (owner, 2026-10-28, #304). Where window
   * opacity isn't applied (Electron documents `setOpacity` as doing nothing on Linux), the page's own
   * redraw does it. */
  private revealed = 0;
  private awaitingDrawing = false;
  private phase: Phase = { kind: "idle" };
  /** The overlay takes clicks: the pointer is over the chat window, the note or a tip (`ChatHitTest`
   * "pointer"); or one of them shows (`ChatHitTest` "frame"). */
  private takesClicks = false;
  /** The note for a text not pasted shows, and copies it when clicked (ADR-DESK-042). */
  private note = false;
  /** A tip shows by the pill, its "Don't show again" to click (ADR-DESK-021, amendment 2026-12-17). */
  private tip = false;
  private measuredChatHeight: number | null = null;
  /** The overlay was placed afresh: its view's state changed. */
  onPlace: (() => void) | undefined;

  constructor(
    private readonly window: OverlaySurface,
    /** The caret of the hold under way's target, in top-left screen points; null without one. */
    private readonly caret: () => Rect | null,
    /** Optional platform restriction, such as regions outside Windows Start/Search. */
    private readonly placementArea?: (workArea: Rect) => Rect | null,
    /** A platform's safe position when global caret coordinates are unavailable. */
    private readonly fallbackAnchor?: (workArea: Rect) => Rect,
    private readonly chatHitTest: ChatHitTest = "pointer",
  ) {}

  /** Whether a click now goes to the overlay (the chat window, its bubbles, the note or a tip), not to the
   * app under it (`ChatHitTest`). */
  get isTakingClicks(): boolean {
    return this.takesClicks;
  }

  get opensUpward(): boolean {
    return this.placedUpward;
  }

  /** The overlay's latest showing afresh, for the page to say when it has drawn it. */
  get reveal(): number {
    return this.revealed;
  }

  /** The page drew the state of the showing `reveal`: the overlay shows, if that is the showing still
   * waiting. The chat window waits for its measurement instead (`fitChat`). */
  drawn(reveal: number): void {
    if (!this.awaitingDrawing || reveal !== this.revealed || this.chat !== null) return;
    this.awaitingDrawing = false;
    this.window.setOpacity(1);
  }

  get bubblesFitUnder(): boolean {
    return this.placedBubblesFitUnder;
  }

  /** Where the pill of the hold under way shows, or would: at the caret the request was spoken over,
   * or the pointer without one (`pillPosition`, its top edge's center), with its display's work area
   * and whether agent mode's bubbles go under it. The paste history opens by it, as the chat window
   * does (ADR-DESK-043). */
  get pillPlace(): { pill: Point; workArea: Rect; bubblesUnder: boolean } {
    // No hold under way: the last hold's caret is not this place.
    const anchor = this.anchor ?? this.holdCaret() ?? this.pointer();
    const workArea = this.workArea(anchor);
    return { pill: pillPosition(anchor, workArea), workArea, bubblesUnder: bubblesFitUnder(anchor, config.pillHeight, workArea) };
  }

  /** Where the chat window shows, while it does. */
  get chatPlacement(): ChatPlacement | null {
    const chat = this.chat;
    if (chat === null) return null;
    const logical = rounded(this.chatFrame(chat.side.maxHeight));
    const actual = this.window.getBounds();
    const frameOffset = { x: logical.x - actual.x, top: logical.y - actual.y, bottom: logical.y + logical.height - actual.y - actual.height };
    return { ...(Object.values(frameOffset).some((offset) => offset !== 0) ? { frameOffset } : {}), ...chat.side, ...(chat.workArea.width - 2 * config.overlayEdgeInset < config.chatWidth ? { width: Math.max(0, chat.workArea.width - 2 * config.overlayEdgeInset) } : {}), bubblesUnder: chat.bubblesUnder, pillX: chat.pill.x - actual.x };
  }

  /** Shows the overlay for `phase`, and the chat window over its pill while it is open (`chatOpen`),
   * where it opened: a follow-up's pill shows under it. */
  update(phase: Phase, chatOpen = false): void {
    // Closed at quit, or for Restart to Update, while a hold's late phase or place still arrives.
    if (this.window.isDestroyed()) return;
    if (phase.kind === "arming") this.holding = true;
    else if (phase.kind === "idle") this.holding = false;
    this.requestedChat = chatOpen;
    this.requestedPill = phase.kind !== "idle" && phase.kind !== "arming";
    this.phase = phase;
    if (this.note && phase.kind !== "notPasted") this.endNote();
    if (chatOpen) {
      this.cancelChatShrink();
      this.cancelHide();
      if (this.chat === null) this.showChat();
      return;
    }
    if (this.chat !== null) {
      // Never shown yet (not measured, the overlay transparent): nothing to shrink.
      if (!this.chatUnmeasured) return this.shrinkChat();
      this.hideChat();
    }
    switch (phase.kind) {
      case "idle":
        this.cancelHide();
        this.hideTimer = setTimeout(() => {
          this.hideTimer = null;
          this.window.hide();
        }, config.overlayDismissDuration);
        this.anchor = null;
        return;
      case "notPasted":
        // Not pasted where the user spoke: the note goes where the user is now, at the mouse
        // pointer (ADR-DESK-042), and takes clicks once the page says where it is, or at once.
        if (this.note) return;
        this.cancelHide();
        this.anchor = this.pointer();
        this.note = true;
        this.takesClicks = false;
        if (this.chatHitTest === "frame") this.takeClicks(true);
        this.show();
        return;
      case "arming":
        // A new hold during the previous exit animation: start clean, at the new caret. A chat
        // window just closed stays up, transparent, while its page draws it closed.
        this.cancelHide();
        if (!this.chatClosing) this.window.hide();
        this.anchor = null;
        return;
      default:
        if (this.window.isVisible() && !this.chatClosing) return;
        this.show();
    }
  }

  /** Recompute after a platform exclusion or display changes, including recovery when a shell
   * surface previously left no usable space. Never reveals an idle or still-arming hold. */
  refreshPlacement(): void {
    // Placed once the closing chat has shrunk.
    if (this.chatShrinkTimer !== null) return;
    if (this.requestedChat) {
      // Dragged, it stays where the user put it, kept on screen; hidden while no room is left there
      // (as an undragged one is), and shown again once there is.
      const chat = this.chat;
      if (chat !== null && chat.pillOffset !== null) {
        const at = { ...chat.pill, width: 0, height: 0 };
        if (!this.hasPlacementArea(at)) { this.window.hide(); return; }
        this.placeDraggedChat({ pill: chat.pill, pillOffset: chat.pillOffset }, { x: 0, y: 0 }, this.workArea(at));
        if (!this.window.isVisible()) this.window.showInactive();
        return;
      }
      if (this.chat !== null) this.hideChat();
      this.showChat();
      // A move with unchanged content dimensions need not trigger ResizeObserver again.
      // Reuse the last measured height; a changed width will send a fresh measurement.
      if (this.measuredChatHeight !== null) this.fitChat(this.measuredChatHeight);
    } else if (this.requestedPill) {
      this.show();
    }
  }

  /** The chat window measured itself: only that much of the overlay catches clicks. The overlay stays
   * at the chat's tallest size meanwhile, the page growing the chat in it: resized as the chat grew,
   * it showed each frame a moment out of place, before the page drew the next (owner, 2026-10-04:
   * "the animation is super clunky"). */
  fitChat(height: number): void {
    if (this.chat === null || this.chatShrinkTimer !== null) return;
    this.measuredChatHeight = height;
    if (!this.chatUnmeasured) return;
    this.chatUnmeasured = false;
    this.window.setOpacity(1);
    // Placed under a pointer that has not moved since: it takes clicks there already.
    const pointer = screen.getCursorScreenPoint();
    const frame = this.chatFrame(height);
    if (pointer.x >= frame.x && pointer.x < frame.x + frame.width && pointer.y >= frame.y && pointer.y < frame.y + frame.height) this.pointerOver(true);
  }

  /** The user started dragging the chat window (ADR-DESK-036): it moves from where it is now, the
   * window and the pill in it as one. */
  startChatDrag(): void {
    const chat = this.chat;
    if (chat === null || this.chatShrinkTimer !== null) return;
    this.chatDragFrom = { pill: chat.pill, pillOffset: chat.pill.x - Math.round(this.chatFrame(chat.side.maxHeight).x) };
  }

  /** The chat window dragged by `delta` since the drag started: the overlay moves with it, the pill
   * and its bubbles too, kept on the screen it is dragged to (`draggedChat`), and stays there for
   * follow-ups. */
  dragChat(delta: Point): void {
    const chat = this.chat;
    const from = this.chatDragFrom;
    if (chat === null || from === null || this.chatShrinkTimer !== null) return;
    const moved = { x: Math.round(delta.x), y: Math.round(delta.y) };
    // Not onto a screen with no room left: it stays where it is.
    const to = { x: from.pill.x + moved.x, y: from.pill.y + moved.y, width: 0, height: 0 };
    if (!this.hasPlacementArea(to)) return;
    this.placeDraggedChat(from, moved, this.workArea(to));
  }

  /** The dragged chat window, moved from `from` by `delta`, placed in `workArea`. */
  private placeDraggedChat(from: { pill: Point; pillOffset: number }, delta: Point, workArea: Rect): void {
    const chat = this.chat;
    if (chat === null) return;
    const { pill, pillOffset, side } = draggedChat(from, delta, this.measuredChatHeight ?? chat.side.maxHeight, workArea, chat.side.below, chat.bubblesUnder);
    this.chat = { ...chat, pill, workArea, side, pillOffset };
    this.placeChatSurface();
    this.onPlace?.();
  }

  /** The pointer went over the chat window, the note or a tip, or off it (`ChatHitTest`): the overlay takes
   * clicks only over it, letting the rest through to the app under it. */
  pointerOver(over: boolean): void {
    if ((this.chat === null && !this.note && !this.tip) || this.chatShrinkTimer !== null || this.chatHitTest !== "pointer") return;
    this.takeClicks(over);
  }

  /** A tip shows by the pill, or went. While it shows the overlay takes clicks over it, for its
   * "Don't show again", once the page says the pointer is there; or over its whole frame
   * (`ChatHitTest` "frame"). The chat window and the note keep their own clicks. */
  tipShown(shown: boolean): void {
    if (shown === this.tip) return;
    this.tip = shown;
    if (this.chat !== null || this.note) return;
    this.takeClicks(shown && this.chatHitTest === "frame");
  }

  private takeClicks(over: boolean): void {
    if (over === this.takesClicks) return;
    this.takesClicks = over;
    this.window.setIgnoreMouseEvents(!over, { forward: true });
  }

  /** The note went: the whole overlay lets clicks through again. */
  private endNote(): void {
    this.note = false;
    this.takesClicks = false;
    this.window.setIgnoreMouseEvents(true, { forward: true });
  }

  /** Opens the chat window over the pill, which stays where it is, at the caret the request was
   * spoken over, or the pointer where it was then without one (`pillPosition`, as `position` placed
   * it). */
  private showChat(): void {
    const anchor = this.anchor ?? this.holdCaret() ?? this.pointer();
    if (!this.hasPlacementArea(anchor)) { this.window.hide(); return; }
    const workArea = this.workArea(anchor);
    if (this.standalone === null) this.position();
    const pill = this.standalone!.pill;
    const bubblesUnder = this.placedBubblesFitUnder;
    this.chat = { pill: { ...pill }, workArea, side: chatSide(pill.y, bubblesUnder, workArea), bubblesUnder, pillOffset: null };
    this.chatDragFrom = null;
    this.chatClosing = false;
    this.awaitingDrawing = false;
    this.chatUnmeasured = true;
    this.window.setOpacity(0);
    // Clicks only once the pointer is over the chat, which the page says as it moves; or over the frame.
    this.takesClicks = false;
    this.window.setIgnoreMouseEvents(true, { forward: true });
    if (this.chatHitTest === "frame") this.takeClicks(true);
    this.placeChatSurface();
    this.window.showInactive();
    this.onPlace?.();
  }

  /** Native windows stay on screen; logical content retains its screen anchor inside that surface. */
  private placeChatSurface(): void {
    const chat = this.chat!;
    const frame = rounded(this.chatFrame(chat.side.maxHeight));
    const width = Math.min(frame.width, chat.workArea.width);
    const height = Math.min(frame.height, chat.workArea.height);
    this.window.setBounds({ width, height,
      x: Math.min(Math.max(frame.x, chat.workArea.x), chat.workArea.x + chat.workArea.width - width),
      y: Math.min(Math.max(frame.y, chat.workArea.y), chat.workArea.y + chat.workArea.height - height),
    });
  }

  private chatFrame(height: number): Rect {
    const chat = this.chat;
    if (chat === null) throw new Error("no chat window");
    return chatWindowFrame(chat.pill, height, chat.workArea, chat.side, chat.bubblesUnder, chat.pillOffset ?? undefined);
  }

  /** The chat window closed: its page shrinks it into its pill, letting clicks through meanwhile, and
   * then the overlay leaves its frame and follows the phase of that moment. Once, however often told. */
  private shrinkChat(): void {
    if (this.chatShrinkTimer !== null) return;
    this.takesClicks = false;
    this.window.setIgnoreMouseEvents(true, { forward: true });
    this.chatShrinkTimer = setTimeout(() => {
      this.chatShrinkTimer = null;
      this.hideChat();
      this.update(this.phase, false);
      this.onPlace?.();
    }, config.chatCloseDurationSeconds * 1000);
  }

  private cancelChatShrink(): void {
    if (this.chatShrinkTimer === null) return;
    clearTimeout(this.chatShrinkTimer);
    this.chatShrinkTimer = null;
    // Reopened as it shrank (a follow-up): it takes clicks again over its frame.
    if (this.chat !== null && this.chatHitTest === "frame") this.takeClicks(true);
  }

  private hideChat(): void {
    this.chat = null;
    this.chatUnmeasured = false;
    this.chatClosing = true;
    this.window.setOpacity(0);
    this.takesClicks = false;
    // Click-through, the pointer's moves still reaching the page (a bubble's hover).
    this.window.setIgnoreMouseEvents(true, { forward: true });
  }

  private show(): void {
    if (!this.hasPlacementArea(this.anchor ?? this.holdCaret() ?? this.pointer())) { this.window.hide(); return; }
    // Shown afresh, or placed again before the page drew it: transparent until the page has drawn
    // this placing (`drawn`), so it never shows the last frame it held.
    if (!this.window.isVisible() || this.chatClosing || this.awaitingDrawing) {
      this.chatClosing = false;
      this.revealed += 1;
      this.awaitingDrawing = true;
      this.window.setOpacity(0);
    }
    this.position();
    this.window.showInactive();
  }

  private position(): void {
    // Without a caret (the app doesn't expose one), gather at the mouse pointer.
    const anchor = this.anchor ?? this.holdCaret() ?? this.pointer();
    // Where it was placed, for the chat window to open there even if the pointer moves meanwhile.
    this.anchor = anchor;
    const workArea = this.workArea(anchor);
    // The not-pasted note keeps room under the pill's top for all of it, as tall as it gets.
    const origin = overlayOrigin(anchor, config.overlayCanvasSize, config.pillHeight, workArea, this.note ? config.noteMaxHeight : undefined);
    const canvas = { width: Math.min(config.overlayCanvasSize.width, workArea.width), height: Math.min(config.overlayCanvasSize.height, workArea.height) };
    const pill = { x: Math.round(origin.x) + config.overlayCanvasSize.width / 2, y: Math.round(origin.y) + (config.overlayCanvasSize.height - config.pillHeight) / 2 };
    // Keep the transparent surface on screen, and position the pill independently inside it.
    this.window.setBounds({
      x: Math.round(Math.min(Math.max(origin.x, workArea.x), workArea.x + workArea.width - canvas.width)),
      y: Math.round(Math.min(Math.max(origin.y, workArea.y), workArea.y + workArea.height - canvas.height)),
      ...canvas,
    });
    const actual = this.window.getBounds();
    this.standalone = { pill, placement: { anchor: { x: pill.x - actual.x, y: pill.y - actual.y }, canvas: { width: actual.width, height: actual.height } } };
    this.placedUpward = opensUpward(anchor, config.pillHeight, workArea);
    this.placedBubblesFitUnder = bubblesFitUnder(anchor, config.pillHeight, workArea);
    this.onPlace?.();
  }

  /** The caret of the hold under way, if one is and its caret is known. */
  private holdCaret(): Rect | null {
    return this.holding ? this.caret() : null;
  }

  private pointer(): Rect {
    const mouse = screen.getCursorScreenPoint();
    if (this.fallbackAnchor) return this.fallbackAnchor(screen.getDisplayNearestPoint(mouse).workArea);
    return { x: mouse.x, y: mouse.y, width: 1, height: 1 };
  }

  private hasPlacementArea(anchor: Rect): boolean {
    const area = screen.getDisplayNearestPoint({ x: Math.round(anchor.x + anchor.width / 2), y: Math.round(anchor.y + anchor.height / 2) }).workArea;
    return this.placementArea === undefined || this.placementArea(area) !== null;
  }

  /** The work area of the display `anchor` is on. */
  private workArea(anchor: Rect): Rect {
    const display = screen.getDisplayNearestPoint({ x: Math.round(anchor.x + anchor.width / 2), y: Math.round(anchor.y + anchor.height / 2) }).workArea;
    return this.placementArea?.(display) ?? display;
  }

  private cancelHide(): void {
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }
}

/** The phase the overlay and its page show: a hold whose place is still being found (`placing`) shows
 * as arming, as every hold does for its first `minimumHoldDuration`, until it is known. A hold that has
 * ended shows at once: it has nothing to place. Only the overlay is held back; the dictation itself
 * (microphone, tips, paste) follows the real phase. */
export function shownPhase(phase: Phase, placing: boolean): Phase {
  return placing && !isResting(phase) ? { kind: "arming" } : phase;
}

function rounded(frame: Rect): Rect {
  return { x: Math.round(frame.x), y: Math.round(frame.y), width: Math.round(frame.width), height: Math.round(frame.height) };
}

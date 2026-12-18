// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, describe, expect, test, vi } from "vitest";
import type { BrowserWindow } from "electron";
import * as config from "../../src/core/config.js";
import type { Phase } from "../../src/core/dictation/controller.js";
import { bubbleRow, type Rect } from "../../src/core/ui/overlayGeometry.js";
import { OverlayWindowController, shownPhase } from "../../src/main/overlayWindow.js";
import { shellPlacementArea } from "../../src/main/native/windows/overlayArea.js";
import { linuxFallbackAnchor } from "../../src/main/native/linux/overlayArea.js";

/** One display, and the mouse pointer in its middle; a test may move the pointer or use another
 * display, and puts them back. */
const workArea = { x: 0, y: 0, width: 1440, height: 900 };
const pointerAtRest = { x: 720, y: 450 };
const screenNow = { pointer: pointerAtRest, workArea };
vi.mock("electron", () => ({
  screen: {
    getCursorScreenPoint: () => screenNow.pointer,
    getDisplayNearestPoint: () => ({ workArea: screenNow.workArea }),
  },
}));

/** The overlay window as far as the controller uses it. */
function overlayWindow(): BrowserWindow {
  let visible = false;
  let bounds = { x: 0, y: 0, ...config.overlayCanvasSize };
  return {
    isVisible: () => visible, isDestroyed: () => false,
    showInactive: () => {
      visible = true;
    },
    hide: () => {
      visible = false;
    },
    setBounds(value: Rect) { bounds = value; },
    getBounds: () => bounds,
    setOpacity() {},
  } as unknown as BrowserWindow;
}

/** Every shape any overlay window was cut to. Cutting the window (`setShape`) crashed Xwayland on
 * Ubuntu, so no overlay, in any mode or state, ever cuts it. */
let shapesTaken: unknown[] = [];
afterEach(() => {
  const taken = shapesTaken;
  shapesTaken = [];
  expect(taken).toEqual([]);
});

/** An overlay window that keeps its bounds and whether it lets the mouse through. */
function recordingWindow(): { window: BrowserWindow; bounds: () => Rect; ignoresMouse: () => boolean; forwardsMouse: () => boolean; visible: () => boolean; opacity: () => number; opaqueFrames: () => Rect[] } {
  let visible = false;
  let opacity = 1;
  /** Every frame the window took while it showed at full opacity. */
  const opaqueFrames: Rect[] = [];
  let ignoresMouse = true;
  let forwardsMouse = true;
  let bounds: Rect = { x: 0, y: 0, ...config.overlayCanvasSize };
  const window = {
    isVisible: () => visible, isDestroyed: () => false,
    showInactive: () => {
      visible = true;
    },
    hide: () => {
      visible = false;
    },
    setBounds: (rect: Rect) => {
      bounds = rect;
      if (opacity === 1) opaqueFrames.push(rect);
    },
    setOpacity: (value: number) => {
      if (value === 1 && opacity !== 1) opaqueFrames.push(bounds);
      opacity = value;
    },
    getBounds: () => bounds,
    setIgnoreMouseEvents: (ignore: boolean, options?: { forward?: boolean }) => {
      ignoresMouse = ignore;
      forwardsMouse = options?.forward === true;
    },
    setShape: (rects: Rect[]) => {
      shapesTaken.push(rects);
    },
  } as unknown as BrowserWindow;
  return { window, bounds: () => bounds, ignoresMouse: () => ignoresMouse, forwardsMouse: () => forwardsMouse, visible: () => visible, opacity: () => opacity, opaqueFrames: () => opaqueFrames };
}

/** A closed chat window's page shrinks it into its pill meanwhile (real timers). */
const chatShrunk = () => new Promise<void>((resolve) => setTimeout(resolve, config.chatCloseDurationSeconds * 1000 + 20));

describe("OverlayWindowController", () => {
  test("a listening pill moves, hides and returns as shell coverage changes", async () => {
    let exclusions: Rect[] = [];
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window,
      () => ({ x: 100, y: 300, width: 1, height: 20 }),
      (area) => shellPlacementArea(area, exclusions));
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(overlay.visible()).toBe(true));
    const original = { ...overlay.bounds() };

    exclusions = [{ x: 0, y: 0, width: 700, height: 900 }];
    controller.refreshPlacement();
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds().x).toBeGreaterThan(original.x);
    expect(pillOnScreen(overlay.bounds(), controller).x).toBeGreaterThanOrEqual(724);
    expect(overlay.ignoresMouse()).toBe(true);

    exclusions = [workArea];
    controller.refreshPlacement();
    expect(overlay.visible()).toBe(false);

    exclusions = [];
    controller.refreshPlacement();
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds()).toEqual(original);
    expect(overlay.ignoresMouse()).toBe(true);
  });

  /** Where the overlay opens reaches its view: at a caret near the screen's bottom it opens upward
   * (so the hands-free tip goes above the pill), mid-screen downward, and each placing says so
   * (`onPlace`), for the view's state to be pushed afresh. */
  test("each placing tells the view which way the overlay opens", async () => {
    let caret: Rect = { x: 400, y: workArea.height - 20, width: 1, height: 16 };
    const controller = new OverlayWindowController(overlayWindow(), () => caret);
    const placed: boolean[] = [];
    controller.onPlace = () => placed.push(controller.opensUpward);

    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(placed).toHaveLength(1));
    expect(controller.opensUpward).toBe(true);

    controller.update({ kind: "idle" });
    caret = { x: 400, y: 300, width: 1, height: 16 };
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(placed).toHaveLength(2));

    expect(placed).toEqual([true, false]);
    expect(controller.opensUpward).toBe(false);
  });

  /** Where the overlay opens decides whether agent mode's bubbles go under the pill: mid-screen they
   * do; a caret with room under it for the pill and the tip but not a row of bubbles too keeps the pill
   * under it and puts them over it; at the bottom the overlay opens upward and they go over it too. */
  test("each placing tells the view whether the bubbles fit under the pill", async () => {
    const room = config.overlayCaretGap + config.pillHeight + config.tipFootprint;
    const bottom = workArea.y + workArea.height;
    const carets: Rect[] = [
      { x: 400, y: 300, width: 1, height: 16 },
      { x: 400, y: bottom - room - 16, width: 1, height: 16 },
      { x: 400, y: bottom - 20, width: 1, height: 16 },
    ];
    let caret = carets[0] as Rect;
    const controller = new OverlayWindowController(overlayWindow(), () => caret);
    const placed: [boolean, boolean][] = [];
    controller.onPlace = () => placed.push([controller.opensUpward, controller.bubblesFitUnder]);

    for (const next of carets) {
      caret = next;
      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      await vi.waitFor(() => expect(placed).toHaveLength(carets.indexOf(next) + 1));
      controller.update({ kind: "idle" });
    }

    expect(placed).toEqual([
      [false, true],
      [false, false],
      [true, false],
    ]);
  });

  /** Where the pill is on screen, its top edge's center, in the overlay's canvas at `bounds`, or in
   * the chat window at `bounds` as `controller` places it (its bubbles `row` over it, or none). */
  function pillOnScreen(bounds: Rect, controller?: OverlayWindowController): { x: number; y: number } {
    const placement = controller?.chatPlacement;
    if (!placement) {
      const anchor = controller?.overlayPlacement?.anchor ?? { x: bounds.width / 2, y: (bounds.height - config.pillHeight) / 2 };
      return { x: bounds.x + anchor.x, y: bounds.y + anchor.y };
    }
    const margin = config.chatShadowMargin;
    const overBubbles = placement.bubblesUnder ? 0 : config.agentBubbleGap + config.agentBubbleDiameter;
    const y = placement.below ? bounds.y + (placement.frameOffset?.top ?? 0) + margin + overBubbles : bounds.y + bounds.height + (placement.frameOffset?.bottom ?? 0) - margin - config.chatStripHeight + overBubbles;
    return { x: bounds.x + placement.pillX, y };
  }

  /** A dragged chat window, opened by a caret with the shell's surfaces `exclusions` (live: a test
   * changes them) kept clear (`shellPlacementArea`). */
  async function draggableChat(exclusions: { current: Rect[] }, height = 120) {
    const caret: Rect = { x: 200, y: 600, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret, (area) => shellPlacementArea(area, exclusions.current));
    const placed: unknown[] = [];
    controller.onPlace = () => placed.push(controller.chatPlacement);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    controller.update({ kind: "idle" }, true);
    controller.fitChat(height);
    return { overlay, controller, placed };
  }

  /** The chat as tall as it measured, over its pill: its top on the screen. */
  const chatTop = (bounds: Rect, height: number) => bounds.y + bounds.height - config.chatShadowMargin - config.chatStripHeight - config.chatPillGap - height;

  /** Each move of a drag is told to the page, with how tall the chat may grow there; dragged to the
   * screen's top, the chat as tall as it measured reaches it, and may grow no further than the room. */
  test("a dragged chat window tells the page where it is, and how far it may grow", async () => {
    const { overlay, controller, placed } = await draggableChat({ current: [] });
    const before = placed.length;
    controller.startChatDrag();
    controller.dragChat({ x: 10, y: 0 });
    controller.dragChat({ x: 20, y: -5_000 });
    expect(placed.length).toBe(before + 2);
    expect(placed.at(-1)).toEqual(controller.chatPlacement);
    const placement = controller.chatPlacement;
    if (placement === null) throw new Error("no chat placement");
    expect(chatTop(overlay.bounds(), 120) + (placement.frameOffset?.bottom ?? 0)).toBe(workArea.y + config.overlayEdgeInset);
    expect(placement.maxHeight).toBe(120);
    expect(placement.below).toBe(false);
  });

  /** Dragged once the shell's surfaces have changed the room around it (the area widened, or grown
   * short), the window and the pill still move together, by the drag, and the chat fits the room. */
  /** Dragged onto another display, the chat window is kept in that display's work area, not the one
   * it came from, and its pill moves with it. */
  test("a chat window dragged onto another display moves there whole", async () => {
    const screen = (await import("electron")).screen;
    const other = { x: workArea.width, y: -200, width: 1280, height: 800 };
    const nearest = vi.spyOn(screen, "getDisplayNearestPoint").mockImplementation((point) => ({ workArea: point.x >= other.x ? other : workArea }) as Electron.Display);
    try {
      const { overlay, controller } = await draggableChat({ current: [] });
      const before = overlay.bounds();
      const beforeX = before.x + (controller.chatPlacement?.frameOffset?.x ?? 0);
      const pill = pillOnScreen(before, controller);
      controller.startChatDrag();
      controller.dragChat({ x: 1500, y: -100 });
      const after = overlay.bounds();
      expect(after.x + (controller.chatPlacement?.frameOffset?.x ?? 0)).toBe(beforeX + 1500);
      expect(after.y).toBe(before.y - 100);
      expect(pillOnScreen(after, controller)).toEqual({ x: pill.x + 1500, y: pill.y - 100 });
      expect(after.x + config.chatShadowMargin).toBeGreaterThanOrEqual(other.x);
      expect(after.x + after.width - config.chatShadowMargin).toBeLessThanOrEqual(other.x + other.width);
    } finally {
      nearest.mockRestore();
    }
  });

  /** Opened in a narrow strip beside the shell's surfaces, the chat window and its pill move by the
   * drag from the first move on: no jump to where a full-width window would put the pill. */
  test("the first drag from a narrow area moves the window and its pill by the drag", async () => {
    const { overlay, controller } = await draggableChat({ current: [{ x: 300, y: 0, width: 1140, height: 900 }] });
    const before = overlay.bounds();
    const pill = pillOnScreen(before, controller);
    expect(controller.chatPlacement?.width).toBeLessThan(config.chatWidth);
    controller.startChatDrag();
    controller.dragChat({ x: 0, y: -10 });
    expect(overlay.bounds()).toEqual({ ...before, y: before.y - 10 });
    expect(pillOnScreen(overlay.bounds(), controller)).toEqual({ ...pill, y: pill.y - 10 });
  });

  test("a dragged chat window moves as one as the room around it changes", async () => {
    const exclusions = { current: [{ x: 300, y: 0, width: 1140, height: 900 }] };
    const { overlay, controller } = await draggableChat(exclusions, config.chatMaxHeight);
    controller.startChatDrag();
    controller.dragChat({ x: 0, y: -10 });
    exclusions.current = [];
    controller.refreshPlacement();
    const widened = overlay.bounds();
    const beforeX = widened.x + (controller.chatPlacement?.frameOffset?.x ?? 0);
    const pill = pillOnScreen(widened, controller);
    controller.startChatDrag();
    controller.dragChat({ x: 20, y: 0 });
    expect(overlay.bounds().x + (controller.chatPlacement?.frameOffset?.x ?? 0)).toBe(beforeX + 20);
    expect(pillOnScreen(overlay.bounds(), controller)).toEqual({ ...pill, x: pill.x + 20 });

    // Grown short (the shell over the top of the screen), it fits under the shell, above its pill.
    exclusions.current = [{ x: 0, y: 0, width: 1440, height: 600 }];
    const short = shellPlacementArea(workArea, exclusions.current);
    if (short === null) throw new Error("no room left");
    controller.refreshPlacement();
    const placement = controller.chatPlacement;
    expect(placement?.below).toBe(false);
    expect(placement?.maxHeight).toBeLessThan(config.chatMaxHeight);
    const frame = overlay.bounds();
    const tallest = placement?.maxHeight ?? 0;
    expect(chatTop(frame, tallest) + (placement?.frameOffset?.bottom ?? 0)).toBeGreaterThanOrEqual(short.y);
    expect(frame.y + frame.height - config.chatShadowMargin).toBeLessThanOrEqual(short.y + short.height);
  });

  /** With no room left where it was dragged (the shell over the whole screen), the chat window hides,
   * as an undragged one does, and drags no further; once there is room again, it shows where it was. */
  test("a dragged chat window hides while no room is left, and comes back", async () => {
    const exclusions = { current: [] as Rect[] };
    const { overlay, controller } = await draggableChat(exclusions);
    controller.startChatDrag();
    controller.dragChat({ x: 100, y: -50 });
    const dragged = overlay.bounds();
    exclusions.current = [workArea];
    controller.refreshPlacement();
    expect(overlay.visible()).toBe(false);
    controller.startChatDrag();
    controller.dragChat({ x: 50, y: 0 });
    expect(overlay.bounds()).toEqual(dragged);

    exclusions.current = [];
    controller.refreshPlacement();
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds()).toEqual(dragged);
  });

  /** Dragging the chat window (ADR-DESK-036 amendment) moves the overlay by the drag, the pill and
   * its bubbles with the chat; it stays there for follow-ups and as the screen's shell changes, kept
   * on screen; the next chat window opens by the caret again. A drag not started, or after the window
   * closed, moves nothing. */
  test("a dragged chat window moves with its pill, and stays", async () => {
    const caret: Rect = { x: 400, y: 600, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    controller.update({ kind: "idle" }, true);
    controller.fitChat(120);
    const opened = overlay.bounds();
    const pill = pillOnScreen(opened, controller);

    controller.dragChat({ x: 300, y: -200 });
    expect(overlay.bounds()).toEqual(opened);
    controller.startChatDrag();
    controller.dragChat({ x: 150, y: -100 });
    controller.dragChat({ x: 300.4, y: -200 });
    const dragged = overlay.bounds();
    expect(dragged).toEqual({ ...opened, x: opened.x + 300, y: opened.y - 200 });
    expect(pillOnScreen(dragged, controller)).toEqual({ x: pill.x + 300, y: pill.y - 200 });

    // Dragged far past the screen's edge, it stays on screen.
    controller.dragChat({ x: 5_000, y: -5_000 });
    expect(overlay.bounds().x + overlay.bounds().width - config.chatShadowMargin).toBeLessThanOrEqual(workArea.x + workArea.width);
    expect(overlay.bounds().y + overlay.bounds().height - config.chatShadowMargin - 120 - config.chatPillGap - config.chatStripHeight).toBeGreaterThanOrEqual(workArea.y);
    controller.dragChat({ x: 300, y: -200 });
    expect(overlay.bounds()).toEqual(dragged);

    // A follow-up, and the shell's coverage changing, leave it where it was dragged.
    controller.update({ kind: "arming" }, true);
    controller.update({ kind: "listening" }, true);
    controller.refreshPlacement();
    expect(overlay.bounds()).toEqual(dragged);
    expect(pillOnScreen(overlay.bounds(), controller)).toEqual({ x: pill.x + 300, y: pill.y - 200 });

    controller.update({ kind: "idle" }, false);
    controller.startChatDrag();
    controller.dragChat({ x: -100, y: 0 });
    expect(overlay.bounds()).toEqual(dragged);
    await chatShrunk();
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    controller.update({ kind: "idle" }, true);
    controller.fitChat(120);
    expect(overlay.bounds()).toEqual(opened);
    controller.dragChat({ x: 300, y: -200 });
    expect(overlay.bounds()).toEqual(opened);
  });

  /** A chat under its pill (the caret near the screen's top) moves whole with it, and stays under it. */
  test("a chat window below its pill moves whole and stays below it", async () => {
    const caret: Rect = { x: 500, y: 100, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    controller.update({ kind: "idle" }, true);
    controller.fitChat(120);
    expect(controller.chatPlacement?.below).toBe(true);
    const before = overlay.bounds();
    const pill = pillOnScreen(before, controller);
    controller.startChatDrag();
    controller.dragChat({ x: 60, y: 40 });
    expect(controller.chatPlacement?.below).toBe(true);
    expect(overlay.bounds()).toEqual({ ...before, x: before.x + 60, y: before.y + 40 });
    expect(pillOnScreen(overlay.bounds(), controller)).toEqual({ x: pill.x + 60, y: pill.y + 40 });
  });

  /** Opening the chat window moves and grows the overlay before its page has laid the chat out: it
   * stays transparent until the page has measured the chat, so the pill never shows a frame away from
   * where it is (red-verified); closed before that, it is not left transparent: the next pill shows
   * once its page has drawn it. */
  test("the chat window shows only once measured", async () => {
    const caret: Rect = { x: 400, y: 500, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    const placed: unknown[] = [];
    controller.onPlace = () => placed.push(controller.chatPlacement);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(placed).toHaveLength(1));
    const canvas = overlay.bounds();

    controller.update({ kind: "running", tool: "answer" }, true);
    expect(overlay.opacity()).toBe(0);
    expect(overlay.opaqueFrames().filter((frame) => frame.width !== canvas.width)).toEqual([]);
    controller.fitChat(120);
    expect(overlay.opacity()).toBe(1);
    controller.fitChat(160);
    // At the chat's tallest throughout: the page grows the chat in it.
    expect(overlay.opaqueFrames().filter((frame) => frame.width !== canvas.width)).toEqual([overlay.bounds()]);

    controller.update({ kind: "idle" }, false);
    await chatShrunk();
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    controller.update({ kind: "running", tool: "answer" }, true);
    expect(overlay.opacity()).toBe(0);
    controller.update({ kind: "idle" }, false);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    expect(overlay.visible()).toBe(true);
    controller.drawn(controller.reveal);
    expect(overlay.opacity()).toBe(1);
  });

  /** A message shown with no hold under way (a hotkey refused before any capture: signed out, a
   * permission lost) shows at the pointer, as with no hold ever made, never at the caret of the last
   * hold, which may be in a window long gone; a failure inside a hold stays where its pill was. */
  test("a failure with no hold under way shows at the pointer, not at the last hold's caret", async () => {
    const failure = { kind: "failed", message: "Failed." } as const;
    const fresh = recordingWindow();
    new OverlayWindowController(fresh.window, () => null).update(failure);
    const atPointer = fresh.bounds();

    const caret: Rect = { x: 400, y: 500, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    controller.update({ kind: "arming" });
    controller.update({ kind: "listening" });
    const atCaret = overlay.bounds();
    expect(atCaret).not.toEqual(atPointer);
    controller.update(failure);
    expect(overlay.bounds()).toEqual(atCaret);

    controller.update({ kind: "idle" });
    await vi.waitFor(() => expect(overlay.visible()).toBe(false), { timeout: config.overlayDismissDuration * 4 });
    controller.update(failure);
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds()).toEqual(atPointer);
  });

  /** The hold is under way from its arming, not from its listening: a short hold placed only after its
   * release (arming, then transcribing) and a hold failing before it listened show at its caret. */
  test.each([
    ["transcribing", { kind: "transcribing" }],
    ["failed", { kind: "failed", message: "Failed." }],
  ] as const)("a hold that goes from arming straight to %s shows at its caret", (_name, next) => {
    const fresh = recordingWindow();
    new OverlayWindowController(fresh.window, () => null).update(next);
    const atPointer = fresh.bounds();
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
    controller.update({ kind: "arming" });
    controller.update(next);
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds()).not.toEqual(atPointer);
  });

  /** Where the pill of the hold under way is, for the paste history to open by (ADR-DESK-043): at
   * the caret, as placed; the pointer's once the hold is over, or before its caret is found. */
  test("the pill's place is the caret's while a hold shows, else the pointer's", async () => {
    const caret: Rect = { x: 400, y: 500, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    const placed: unknown[] = [];
    controller.onPlace = () => placed.push(controller.chatPlacement);
    const atPointer = controller.pillPlace;
    expect(atPointer.workArea).toEqual(workArea);

    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(placed).toHaveLength(1));
    const pill = pillOnScreen(overlay.bounds(), controller);
    const place = controller.pillPlace;
    // The window's origin is rounded: within a point.
    expect(Math.abs(place.pill.x - pill.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(place.pill.y - pill.y)).toBeLessThanOrEqual(1);
    expect(place.pill).not.toEqual(atPointer.pill);
    expect(place.bubblesUnder).toBe(true);

    controller.update({ kind: "idle" });
    expect(controller.pillPlace).toEqual(atPointer);

    // By the bottom of the screen a row of bubbles has no room under the pill: they go over it, and
    // the place says so, for the paste history to open where the chat would (red-verified).
    caret.y = workArea.y + workArea.height - 20;
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(placed).toHaveLength(2));
    expect(controller.pillPlace.bubblesUnder).toBe(false);
  });

  /** The overlay takes the mouse, as the chat window, opened over the pill at the caret the request
   * was spoken over, only while the chat is open; the pill stays where it was as it opens and as it
   * fits the height the chat window measures, and closed it lets every click through again (the
   * pointer's moves still reaching the page, for a bubble's hover), and a chat's height measured
   * after it closed doesn't resize it. Here and below, `isTakingClicks` says what the window does:
   * a click it takes is on the chat, and doesn't close it (#250). */
  test("the chat window takes the mouse only while it is open, and the pill stays put", async () => {
    const caret: Rect = { x: 400, y: 500, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    const placed: unknown[] = [];
    controller.onPlace = () => placed.push(controller.chatPlacement);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(placed).toHaveLength(1));
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    const pill = pillOnScreen(overlay.bounds(), controller);

    controller.update({ kind: "running", tool: "answer" }, true);
    // Over the chat only, as the page says the pointer is.
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(false);
    expect(controller.isTakingClicks).toBe(true);
    controller.pointerOver(false);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    expect(overlay.forwardsMouse()).toBe(true);
    controller.pointerOver(true);
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds().width).toBe(config.chatWidth + 2 * config.chatShadowMargin);
    expect(placed).toEqual([null, { below: false, maxHeight: config.chatMaxHeight, bubblesUnder: true, pillX: expect.any(Number) as number }]);
    expect(pillOnScreen(overlay.bounds(), controller)).toEqual(pill);
    // Over the pill: the window's top well above it.
    expect(overlay.bounds().y).toBeLessThan(pill.y - config.chatMaxHeight);
    const opened = overlay.bounds();
    controller.fitChat(120);
    expect(overlay.bounds()).toEqual(opened);
    expect(pillOnScreen(overlay.bounds(), controller)).toEqual(pill);

    // The request's end, and a follow-up, leave it open where it is.
    const fitted = overlay.bounds();
    controller.update({ kind: "idle" }, true);
    controller.update({ kind: "arming" }, true);
    expect(overlay.bounds()).toEqual(fitted);
    expect(overlay.visible()).toBe(true);

    controller.update({ kind: "idle" }, false);
    // Shrinking into its pill, where it was, it lets every click through already.
    expect(controller.chatPlacement).not.toBeNull();
    expect(overlay.bounds()).toEqual(fitted);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    await chatShrunk();
    expect(controller.chatPlacement).toBeNull();
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    expect(overlay.forwardsMouse()).toBe(true);
    const closed = overlay.bounds();
    controller.fitChat(200);
    controller.pointerOver(true);
    expect(overlay.bounds()).toEqual(closed);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
  });

  /** The page says the pointer is over `.chat, .bubble` on every move: over a pill bubble once the
   * chat has closed, the overlay must still let clicks through to the app under it. */
  test("a closed chat window never takes clicks, even over a bubble", async () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "running", tool: "answer" }, true);
    // The pointer never went over the open chat window.
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    controller.update({ kind: "idle" }, false);
    controller.update({ kind: "listening" });
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    expect(overlay.forwardsMouse()).toBe(true);
  });

  /** A chat window placed under a pointer that has not moved since takes its click: the page says
   * where the pointer is only as it moves. */
  test("a chat window opened under the resting pointer takes its click", () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    controller.update({ kind: "running", tool: "answer" }, true);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(controller.isTakingClicks).toBe(false);
    const tallest = overlay.bounds();
    // The pointer the chat opened at: the pill's, under the chat.
    screenNow.pointer = { x: pointerAtRest.x, y: tallest.y + tallest.height - config.chatShadowMargin - 1 };
    try {
      controller.fitChat(120);
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
    } finally {
      screenNow.pointer = pointerAtRest;
    }

    // Elsewhere, clicks go through until the pointer moves over it.
    controller.update({ kind: "idle" }, false);
    controller.update({ kind: "running", tool: "answer" }, true);
    screenNow.pointer = { x: pointerAtRest.x, y: tallest.y + 1 };
    try {
      controller.fitChat(120);
      expect(overlay.ignoresMouse()).toBe(true);
      expect(controller.isTakingClicks).toBe(false);
    } finally {
      screenNow.pointer = pointerAtRest;
    }
  });

  /** Where a click-through window gets no pointer moves (Linux), and the app can't learn where the
   * pointer is over another app's window either, the overlay at the chat's tallest takes clicks over
   * its whole frame from the moment the chat window opens, whatever the page says, and never takes a
   * shape (that crashed Xwayland). Closed, it lets clicks through while its page shrinks it into its
   * pill, and after. */
  test.each([
    ["over", 500],
    ["under", 40],
  ])("over its whole frame, the chat window %s the pill takes clicks while it shows", (_, y) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null, undefined, undefined, "frame");
    screenNow.pointer = { x: 400, y };
    try {
      controller.update({ kind: "running", tool: "answer" }, true);
      const tallest = overlay.bounds();
      expect(tallest.height).toBe(2 * config.chatShadowMargin + config.chatMaxHeight + config.chatPillGap + config.chatStripHeight);
      expect(controller.chatPlacement?.below).toBe(y < 100);
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
      controller.fitChat(120);
      expect(overlay.bounds()).toEqual(tallest);
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
      // The page's word on the pointer is not taken.
      controller.pointerOver(false);
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
      // Placed afresh, it still takes them.
      controller.refreshPlacement();
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);

      controller.update({ kind: "idle" }, false);
      expect(controller.chatPlacement).not.toBeNull();
      expect(overlay.ignoresMouse()).toBe(true);
      expect(controller.isTakingClicks).toBe(false);
      controller.pointerOver(true);
      expect(overlay.ignoresMouse()).toBe(true);
      expect(controller.isTakingClicks).toBe(false);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000 + config.overlayDismissDuration);
      expect(controller.chatPlacement).toBeNull();
      expect(overlay.visible()).toBe(false);
      expect(overlay.ignoresMouse()).toBe(true);
      expect(controller.isTakingClicks).toBe(false);

      // Opened again, it takes clicks again.
      controller.update({ kind: "running", tool: "answer" }, true);
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
      controller.update({ kind: "idle" }, false);
      expect(overlay.ignoresMouse()).toBe(true);
      expect(controller.isTakingClicks).toBe(false);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000 + config.overlayDismissDuration);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      screenNow.pointer = pointerAtRest;
      vi.useRealTimers();
    }
  });

  /** Over its whole frame, a follow-up as the chat window shrinks takes clicks again, as before it
   * closed, and still does once the shrink would have ended. */
  test("over its whole frame, a follow-up as the chat window shrinks takes clicks again", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null, undefined, undefined, "frame");
    screenNow.pointer = { x: 400, y: 500 };
    try {
      controller.update({ kind: "running", tool: "answer" }, true);
      controller.fitChat(120);
      controller.update({ kind: "idle" }, false);
      expect(overlay.ignoresMouse()).toBe(true);
      expect(controller.isTakingClicks).toBe(false);
      controller.update({ kind: "arming" }, true);
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000);
      expect(controller.chatPlacement).not.toBeNull();
      expect(overlay.ignoresMouse()).toBe(false);
      expect(controller.isTakingClicks).toBe(true);
    } finally {
      screenNow.pointer = pointerAtRest;
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  /** Where the page says where the pointer is (macOS, Windows), it alone decides the clicks: the chat
   * window opened takes none until the pointer is over it. */
  test("where the page says where the pointer is, the chat window takes clicks only under it", () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    screenNow.pointer = { x: 400, y: 500 };
    try {
      controller.update({ kind: "running", tool: "answer" }, true);
      // The pointer elsewhere as the chat measures itself.
      screenNow.pointer = { x: workArea.width - 1, y: workArea.height - 1 };
      controller.fitChat(120);
      expect(overlay.ignoresMouse()).toBe(true);
      controller.pointerOver(true);
      expect(overlay.ignoresMouse()).toBe(false);
      controller.pointerOver(false);
      expect(overlay.ignoresMouse()).toBe(true);
    } finally {
      screenNow.pointer = pointerAtRest;
    }
  });

  /** Hidden as the chat window closes, the overlay's last frame would still be the chat, which then
   * showed for a moment as the overlay next did (owner, 2026-10-04: "the previous answer briefly
   * blinks"). It stays up, transparent and click-through, while its page draws the chat away, and is
   * hidden after that; the next hold's pill shows opaque, at the pill's size. */
  test("a closed chat window is drawn away before the overlay hides", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
      controller.update({ kind: "running", tool: "answer" }, true);
      controller.fitChat(120);

      controller.update({ kind: "idle" }, false);
      // The page shrinks the chat into its pill first, in the chat's frame, opaque.
      expect(controller.chatPlacement).not.toBeNull();
      expect(overlay.opacity()).toBe(1);
      expect(overlay.ignoresMouse()).toBe(true);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000 - 1);
      expect(controller.chatPlacement).not.toBeNull();
      vi.advanceTimersByTime(1);
      expect(controller.chatPlacement).toBeNull();
      expect(overlay.visible()).toBe(true);
      expect(overlay.opacity()).toBe(0);
      expect(overlay.ignoresMouse()).toBe(true);
      vi.advanceTimersByTime(config.overlayDismissDuration - 1);
      expect(overlay.visible()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(overlay.visible()).toBe(false);

      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      expect(overlay.visible()).toBe(true);
      controller.drawn(controller.reveal);
      expect(overlay.opacity()).toBe(1);
      expect(overlay.bounds()).toMatchObject(config.overlayCanvasSize);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A window shown again keeps its last frame until its page draws the next one, so the overlay hidden
   * after an agent request's answer showed that answer for a moment as the next hold's pill appeared
   * (owner, 2026-10-28, #304). Shown afresh, after a chat window or a pill alike, it stays transparent
   * until its page says it has drawn the state it is shown for (`drawn`), never on an earlier showing's
   * word. */
  test("a hold's pill shows only once its page has drawn it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
      const hold = async () => {
        controller.update({ kind: "arming" });
        await new Promise<void>(queueMicrotask);
        controller.update({ kind: "listening" });
      };
      const done = () => {
        controller.update({ kind: "idle" }, false);
        vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000 + config.overlayDismissDuration);
        expect(overlay.visible()).toBe(false);
      };
      // An answer in the chat window, closed and drawn away; the overlay hidden.
      controller.update({ kind: "running", tool: "answer" }, true);
      controller.fitChat(120);
      done();

      let earlier: number | null = null;
      for (const after of ["the chat window", "a pill"]) {
        await hold();
        expect(overlay.visible(), after).toBe(true);
        expect(overlay.opacity(), after).toBe(0);
        if (earlier !== null) controller.drawn(earlier);
        expect(overlay.opacity(), `${after}: an earlier showing's drawing`).toBe(0);
        controller.drawn(controller.reveal);
        expect(overlay.opacity(), after).toBe(1);
        earlier = controller.reveal;
        done();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  /** Once drawn, the pill stays shown through its hold, under the same showing: the next phase, or a
   * placing again, doesn't make it transparent; and the next hold starts hidden, as ever. Placed again
   * before its page drew it, it waits for the page to draw it there: each placing pushes the page the
   * showing it waits for, and an earlier one's drawing does nothing. */
  test("a pill shown after a chat window stays shown until its hold ends, and waits for each placing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
      const pushed: number[] = [];
      controller.onPlace = () => pushed.push(controller.reveal);
      controller.update({ kind: "running", tool: "answer" }, true);
      controller.fitChat(120);
      controller.update({ kind: "idle" }, false);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000);
      // Transparent while the closed chat is drawn away: a drawing then shows nothing.
      controller.drawn(controller.reveal);
      expect(overlay.opacity()).toBe(0);
      vi.advanceTimersByTime(config.overlayDismissDuration);

      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      expect(pushed.at(-1)).toBe(controller.reveal);
      const first = controller.reveal;
      controller.refreshPlacement();
      expect(pushed.at(-1)).toBe(controller.reveal);
      controller.drawn(first);
      expect(overlay.opacity()).toBe(0);
      controller.drawn(controller.reveal);
      expect(overlay.opacity()).toBe(1);

      const shown = controller.reveal;
      controller.refreshPlacement();
      controller.update({ kind: "transcribing" });
      expect(overlay.opacity()).toBe(1);
      expect(controller.reveal).toBe(shown);
      controller.update({ kind: "idle" });
      controller.update({ kind: "arming" });
      expect(overlay.visible()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  /** The chat window opening before the pill's page has drawn it still shows only once measured: the
   * pill's drawing doesn't show the chat window's frame. */
  test("a chat window opened as the pill shows still waits to be measured", async () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    const reveal = controller.reveal;
    controller.update({ kind: "running", tool: "answer" }, true);
    controller.drawn(reveal);
    expect(overlay.opacity()).toBe(0);
    controller.fitChat(120);
    expect(overlay.opacity()).toBe(1);
  });

  /** A chat window closed before it was measured leaves the overlay transparent while it is drawn away:
   * the pill's drawing, arriving late, shows nothing then; and the next hold still shows once drawn. */
  test("a pill's late drawing shows nothing once a chat window opened over it has closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
      const hold = async () => {
        controller.update({ kind: "arming" });
        await new Promise<void>(queueMicrotask);
        controller.update({ kind: "listening" });
      };
      await hold();
      const pill = controller.reveal;
      controller.update({ kind: "running", tool: "answer" }, true);
      controller.update({ kind: "idle" }, false);
      expect(controller.chatPlacement).toBeNull();
      expect(overlay.visible()).toBe(true);
      controller.drawn(pill);
      expect(overlay.opacity()).toBe(0);
      vi.advanceTimersByTime(config.overlayDismissDuration);
      expect(overlay.visible()).toBe(false);

      await hold();
      controller.drawn(controller.reveal);
      expect(overlay.visible()).toBe(true);
      expect(overlay.opacity()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /** The note for a text not pasted, shown as the chat window it followed closes, waits for its page's
   * drawing as a pill does, and then shows, taking its click (ADR-DESK-042). */
  test("the not-pasted note after a chat window shows once its page has drawn it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => null);
      controller.update({ kind: "running", tool: "compose" }, true);
      controller.fitChat(120);
      controller.update({ kind: "notPasted", message: "Couldn't paste. Click to copy.", text: "Synthetic reply." }, false);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000);
      expect(controller.chatPlacement).toBeNull();
      expect(overlay.visible()).toBe(true);
      expect(overlay.opacity()).toBe(0);
      controller.drawn(controller.reveal);
      expect(overlay.opacity()).toBe(1);
      controller.pointerOver(true);
      expect(overlay.ignoresMouse()).toBe(false);
      controller.update({ kind: "idle" });
      expect(overlay.ignoresMouse()).toBe(true);
      vi.advanceTimersByTime(config.overlayDismissDuration);
      expect(overlay.visible()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A follow-up as the chat window shrinks into its pill keeps it open, where it was, taking clicks
   * again. */
  test("a follow-up as the chat window shrinks keeps it open where it is", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
      controller.update({ kind: "running", tool: "answer" }, true);
      controller.fitChat(120);
      const open = overlay.bounds();

      controller.update({ kind: "idle" }, false);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 500);
      controller.update({ kind: "arming" }, true);
      vi.advanceTimersByTime(config.chatCloseDurationSeconds * 1000);

      expect(controller.chatPlacement).not.toBeNull();
      expect(overlay.bounds()).toEqual(open);
      expect(overlay.opacity()).toBe(1);
      controller.pointerOver(true);
      expect(overlay.ignoresMouse()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A hold started just as the chat window closes doesn't hide the overlay before its page has drawn
   * the chat away either: it stays transparent until the pill shows. */
  test("a hold started as the chat window closes shows its pill without the chat", async () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => ({ x: 400, y: 500, width: 1, height: 16 }));
    controller.update({ kind: "running", tool: "answer" }, true);
    controller.fitChat(120);
    const opaque = overlay.opaqueFrames().length;

    controller.update({ kind: "idle" }, false);
    controller.update({ kind: "arming" });
    // The chat shrinking into its pill first; then the hold, its window transparent.
    expect(controller.chatPlacement).not.toBeNull();
    await chatShrunk();
    expect(controller.chatPlacement).toBeNull();
    expect(overlay.visible()).toBe(true);
    expect(overlay.opacity()).toBe(0);
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    controller.drawn(controller.reveal);
    expect(overlay.opacity()).toBe(1);
    expect(overlay.opaqueFrames().slice(opaque)).toEqual([overlay.bounds()]);
    expect(overlay.bounds()).toMatchObject(config.overlayCanvasSize);
  });

  /** At a caret near the screen's top there is no room over the pill: the chat window opens under it
   * and its bubbles, the pill staying put as it grows. Near the bottom, where the bubbles went over
   * the pill, it opens over them. Either way it stays on screen. */
  test.each([
    ["top", 40, { below: true, bubblesUnder: true }],
    ["upper middle", 340, { below: true, bubblesUnder: true }],
    ["lower middle", 540, { below: false, bubblesUnder: true }],
    ["bottom", workArea.height - 40, { below: false, bubblesUnder: false }],
  ])("near the %s the chat window keeps clear of the pill and its bubbles", async (_, y, placement) => {
    const caret: Rect = { x: 400, y, width: 1, height: 16 };
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(overlay.visible()).toBe(true));
    const pill = pillOnScreen(overlay.bounds(), controller);

    const bubblesUnder = controller.bubblesFitUnder;
    const bubblesAt = (point: { x: number; y: number }, under: boolean) => bubbleRow({ x: point.x - config.pillHeight / 2, y: point.y, width: config.pillHeight, height: config.pillHeight }, 4, under);
    const bubbles = bubblesAt(pill, bubblesUnder);

    controller.update({ kind: "running", tool: "answer" }, true);

    expect(controller.chatPlacement).toMatchObject(placement);
    for (const height of [config.chatMaxHeight, 120]) {
      controller.fitChat(height);
      const placedPill = pillOnScreen(overlay.bounds(), controller);
      expect(placedPill).toEqual(pill);
      expect(controller.chatPlacement?.bubblesUnder).toBe(bubblesUnder);
      expect(bubblesAt(placedPill, controller.chatPlacement?.bubblesUnder ?? !bubblesUnder)).toEqual(bubbles);
      const margin = config.chatShadowMargin;
      expect(overlay.bounds().y + margin).toBeGreaterThanOrEqual(workArea.y);
      expect(overlay.bounds().y + overlay.bounds().height - margin).toBeLessThanOrEqual(workArea.height);
    }
  });

  /** In an app with no caret the pill shows at the pointer, and the chat window opens there, over the
   * pill, even if the pointer has moved on while the answer ran. */
  test("without a caret the chat window opens where the pill is, not at the pointer", async () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    try {
      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      await vi.waitFor(() => expect(overlay.visible()).toBe(true));
      const pill = pillOnScreen(overlay.bounds(), controller);
      screenNow.pointer = { x: 300, y: 700 };

      controller.update({ kind: "running", tool: "answer" }, true);

      expect(pillOnScreen(overlay.bounds(), controller)).toEqual(pill);
    } finally {
      screenNow.pointer = pointerAtRest;
    }
  });

  /** On a screen too short for the tallest chat window over or under the pill, it opens on the side
   * with more room, no taller than that room, so all of it is on screen: its newest lines, and a
   * question's buttons. The pill stays put. */
  test.each([200, 260, 300])("on a short screen the chat window stays on it, at a caret at %d", async (y) => {
    const short: Rect = { x: 0, y: 25, width: 1024, height: 540 };
    screenNow.workArea = short;
    try {
      const caret: Rect = { x: 400, y, width: 1, height: 16 };
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => caret);
      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      await vi.waitFor(() => expect(overlay.visible()).toBe(true));
      const pill = pillOnScreen(overlay.bounds(), controller);

      controller.update({ kind: "running", tool: "answer" }, true);

      const placement = controller.chatPlacement;
      expect(placement?.maxHeight).toBeLessThan(config.chatMaxHeight);
      for (const height of [config.chatMaxHeight, 120]) {
        controller.fitChat(height);
        expect(pillOnScreen(overlay.bounds(), controller)).toEqual(pill);
        const margin = config.chatShadowMargin;
        expect(overlay.bounds().y + margin, `${height}`).toBeGreaterThanOrEqual(short.y);
        expect(overlay.bounds().y + overlay.bounds().height - margin, `${height}`).toBeLessThanOrEqual(short.y + short.height);
      }
    } finally {
      screenNow.workArea = workArea;
    }
  });

  /** A window a tool opened, dropped when its request fails (`DictationController.teardown`), gives
   * way to the pill saying what failed, where the pill was and letting clicks through; one dropped
   * when the request is canceled leaves nothing once the pill's exit has played. */
  test.each<[string, Phase, boolean]>([
    ["fails", { kind: "failed", message: "Something went wrong. Try again." }, true],
    ["is canceled", { kind: "idle" }, false],
  ])("a tool's window dropped as its request %s gives way to the pill", async (_, end, showsPill) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const caret: Rect = { x: 400, y: 300, width: 1, height: 16 };
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => caret);
      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      await vi.waitFor(() => expect(overlay.visible()).toBe(true));
      const pill = overlay.bounds();
      controller.update({ kind: "running", tool: "answer" });
      controller.update({ kind: "running", tool: "answer" }, true);
      expect(overlay.bounds().width).toBe(config.chatWidth + 2 * config.chatShadowMargin);

      controller.update({ kind: "running", tool: "answer" });
      controller.update(end);
      vi.advanceTimersByTime(config.overlayDismissDuration);

      expect(overlay.visible()).toBe(showsPill);
      expect(overlay.ignoresMouse()).toBe(true);
      expect(overlay.forwardsMouse()).toBe(true);
      if (showsPill) expect(overlay.bounds()).toEqual(pill);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A text not pasted (ADR-DESK-042) says so where the user is now, at the mouse pointer, not at the
   * caret they left; a failure stays where the pill was. */
  test.each<[string, Phase, boolean]>([
    ["not-pasted", { kind: "notPasted", message: "Click to copy.", text: "Hello there." }, true],
    ["failed", { kind: "failed", message: "Failed." }, false],
  ])("a %s note shows at the pointer only when not pasted", async (_, end, atPointer) => {
    const caret: Rect = { x: 200, y: 200, width: 1, height: 16 };
    screenNow.pointer = { x: 1000, y: 600 };
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => caret);
      controller.update({ kind: "arming" });
      await new Promise<void>(queueMicrotask);
      controller.update({ kind: "listening" });
      await vi.waitFor(() => expect(overlay.visible()).toBe(true));
      const atCaret = overlay.bounds();
      controller.update({ kind: "transcribing" });

      controller.update(end);

      expect(overlay.visible()).toBe(true);
      const pill = pillOnScreen(overlay.bounds(), controller);
      if (atPointer) {
        expect(Math.abs(pill.x - screenNow.pointer.x)).toBeLessThanOrEqual(1);
        expect(pill.y).toBeGreaterThan(screenNow.pointer.y);
      } else {
        expect(overlay.bounds()).toEqual(atCaret);
      }
    } finally {
      screenNow.pointer = pointerAtRest;
    }
  });

  /** At the pointer near the bottom of the display, the not-pasted note keeps room under the pill's
   * top for all of it, as tall as it gets (`noteMaxHeight`): it shows the text it copies, taller than
   * the pill and its tip, for which a failure there keeps room (owner, 2026-10-09). */
  test.each([1, 20, 60, 120])("the not-pasted note is all on screen with the pointer %i pt over the bottom", (above) => {
    const bottom = workArea.y + workArea.height;
    screenNow.pointer = { x: 700, y: bottom - above };
    try {
      const overlay = recordingWindow();
      const controller = new OverlayWindowController(overlay.window, () => null);
      controller.update({ kind: "transcribing" });
      controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello there." });
      expect(pillOnScreen(overlay.bounds(), controller).y + config.noteMaxHeight).toBeLessThanOrEqual(bottom);
    } finally {
      screenNow.pointer = pointerAtRest;
    }
  });

  /** The not-pasted note takes clicks where the pointer is over it (macOS, Windows), and the rest of
   * the overlay lets them through; clicked and refused by the clipboard, the note says so where it
   * was, and the overlay lets every click through again. */
  test("the not-pasted note takes clicks only under the pointer, until it goes", async () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    controller.update({ kind: "transcribing" });
    controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello there." });
    const atNote = overlay.bounds();
    expect(overlay.ignoresMouse()).toBe(true);
    expect(overlay.forwardsMouse()).toBe(true);

    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.pointerOver(false);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(overlay.forwardsMouse()).toBe(true);
    controller.pointerOver(true);
    // The same note again (a state push) changes nothing.
    controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello there." });
    expect(overlay.ignoresMouse()).toBe(false);

    controller.update({ kind: "failed", message: "Couldn't copy." });
    expect(overlay.visible()).toBe(true);
    expect(overlay.bounds()).toEqual(atNote);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(overlay.forwardsMouse()).toBe(true);
    // No longer a note: the pointer over it no longer takes clicks.
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(true);
  });

  /** Where the page can't say where the pointer is (Linux), the whole overlay takes clicks while the
   * note shows, whatever the page says, and lets them through again once it goes. */
  test("over its whole frame, the not-pasted note takes clicks while it shows", () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null, undefined, undefined, "frame");
    controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello there." });
    expect(overlay.visible()).toBe(true);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.pointerOver(false);
    expect(overlay.ignoresMouse()).toBe(false);
    // The same note again (a state push) changes nothing.
    controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello there." });
    expect(overlay.ignoresMouse()).toBe(false);
    controller.update({ kind: "arming" });
    expect(overlay.ignoresMouse()).toBe(true);
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(true);
    // The next note takes clicks again.
    controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello again." });
    expect(overlay.ignoresMouse()).toBe(false);
    controller.update({ kind: "failed", message: "Couldn't copy." });
    expect(overlay.ignoresMouse()).toBe(true);
  });

  /** A tip by the pill takes clicks, for its "Don't show again", where the pointer is over it (macOS,
   * Windows), the rest of the overlay letting them through; once it goes, nothing takes clicks, and a
   * tip told again (a state push) changes nothing (ADR-DESK-021, amendment 2026-12-17). */
  test("a tip takes clicks only under the pointer, until it goes", () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    controller.update({ kind: "listening" });
    // No tip: the pointer over the overlay takes no clicks.
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(true);

    controller.tipShown(true);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(overlay.forwardsMouse()).toBe(true);
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.tipShown(true);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.pointerOver(false);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(overlay.forwardsMouse()).toBe(true);

    controller.pointerOver(true);
    controller.tipShown(false);
    expect(overlay.ignoresMouse()).toBe(true);
    expect(overlay.forwardsMouse()).toBe(true);
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(true);
  });

  /** Where the page can't say where the pointer is (Linux), the whole overlay takes clicks while a tip
   * shows, and lets them through again once it goes. */
  test("over its whole frame, a tip takes clicks while it shows", () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null, undefined, undefined, "frame");
    controller.update({ kind: "listening" });
    expect(overlay.ignoresMouse()).toBe(true);
    controller.tipShown(true);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.pointerOver(false);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.tipShown(false);
    expect(overlay.ignoresMouse()).toBe(true);
  });

  /** The chat window keeps its own clicks: a tip coming or going while it is open (or closing)
   * changes none, under the pointer or over the whole frame. */
  test.each(["pointer", "frame"] as const)("a tip leaves the chat window's clicks as they are (%s)", (hitTest) => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null, undefined, undefined, hitTest);
    controller.update({ kind: "listening" }, true);
    if (hitTest === "pointer") {
      controller.pointerOver(false);
      expect(overlay.ignoresMouse()).toBe(true);
      controller.tipShown(true);
      expect(overlay.ignoresMouse()).toBe(true);
      controller.tipShown(false);
      controller.pointerOver(true);
      expect(overlay.ignoresMouse()).toBe(false);
      controller.tipShown(true);
      controller.tipShown(false);
      expect(overlay.ignoresMouse()).toBe(false);
    } else {
      // Measured by its page, it shrinks as it closes.
      controller.fitChat(200);
      expect(overlay.ignoresMouse()).toBe(false);
      controller.tipShown(true);
      controller.tipShown(false);
      expect(overlay.ignoresMouse()).toBe(false);
      // Closing, it lets clicks through as it shrinks; a tip takes none meanwhile.
      controller.update({ kind: "idle" }, false);
      expect(overlay.ignoresMouse()).toBe(true);
      controller.tipShown(true);
      expect(overlay.ignoresMouse()).toBe(true);
    }
  });

  /** The note keeps its own clicks: a tip going while it shows leaves the pointer over the note
   * taking them. */
  test("a tip going leaves the note's clicks as they are", () => {
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => null);
    controller.tipShown(true);
    controller.update({ kind: "notPasted", message: "Click to copy.", text: "Hello there." });
    controller.pointerOver(true);
    expect(overlay.ignoresMouse()).toBe(false);
    controller.tipShown(false);
    expect(overlay.ignoresMouse()).toBe(false);
  });

  /** A caret known only after the chat window opened (a later hold's) doesn't move it back to where
   * the pill would be. */
  test("a caret known after the chat opened leaves it where it opened", async () => {
    let caret: Rect | null = null;
    const overlay = recordingWindow();
    const controller = new OverlayWindowController(overlay.window, () => caret);
    controller.update({ kind: "arming" });
    controller.update({ kind: "idle" }, true);
    const opened = overlay.bounds();
    expect(opened.width).toBe(config.chatWidth + 2 * config.chatShadowMargin);

    caret = { x: 40, y: 40, width: 1, height: 20 };
    controller.update({ kind: "arming" }, true);
    controller.update({ kind: "listening" }, true);
    controller.refreshPlacement();

    expect(overlay.bounds()).toEqual(opened);
  });
});

test("a shell exclusion region constrains the shared pill and interactive chat", async () => {
  const area = { x: 0, y: 0, width: 325, height: 900 };
  const overlay = recordingWindow();
  const controller = new OverlayWindowController(overlay.window, () => ({ x: 750, y: 200, width: 1, height: 20 }), () => area);
  controller.update({ kind: "arming" });
  await new Promise<void>(queueMicrotask);
  controller.update({ kind: "listening" });
  await vi.waitFor(() => expect(overlay.visible()).toBe(true));
  expect(controller.pillPlace.workArea).toEqual(area);
  expect(controller.pillPlace.pill.x).toBe(162.5);
  controller.update({ kind: "running", tool: "answer" }, true);
  controller.fitChat(320);
  controller.pointerOver(true);
  expect(controller.chatPlacement?.width).toBe(325 - 2 * config.overlayEdgeInset);
  expect(overlay.ignoresMouse()).toBe(false);
  const bounds = overlay.bounds();
  expect(bounds.x + config.chatShadowMargin).toBeGreaterThanOrEqual(area.x);
  expect(bounds.x + bounds.width - config.chatShadowMargin).toBeLessThanOrEqual(area.x + area.width);
});

test("no usable area never shows an overlay behind the shell", async () => {
  const overlay = recordingWindow();
  const controller = new OverlayWindowController(overlay.window, () => ({ x: 750, y: 200, width: 1, height: 20 }), () => null);
  controller.update({ kind: "arming" });
  controller.update({ kind: "listening" });
  expect(overlay.visible()).toBe(false);
  controller.update({ kind: "running", tool: "answer" }, true);
  expect(overlay.visible()).toBe(false);
});

test("placement refresh recovers chat after Search leaves no usable area", () => {
  let area: Rect | null = null;
  const overlay = recordingWindow();
  const controller = new OverlayWindowController(overlay.window, () => null, () => area);
  controller.update({ kind: "idle" }, true);
  expect(overlay.visible()).toBe(false);
  area = { x: 0, y: 0, width: 325, height: 900 };
  controller.refreshPlacement();
  expect(overlay.visible()).toBe(true);
  expect(controller.chatPlacement?.width).toBe(325 - 2 * config.overlayEdgeInset);
  area = { x: 900, y: 0, width: 300, height: 900 };
  controller.pointerOver(true);
  controller.refreshPlacement();
  controller.fitChat(200);
  expect(overlay.bounds().x + config.chatShadowMargin).toBeGreaterThanOrEqual(900);
  // Placed afresh, it lets clicks through until the page's next move says the pointer is over it.
  expect(overlay.ignoresMouse()).toBe(true);
  controller.pointerOver(true);
  expect(overlay.ignoresMouse()).toBe(false);
  area = null;
  controller.refreshPlacement();
  expect(overlay.visible()).toBe(false);
});

test("placement refresh does not reveal an idle or arming overlay", async () => {
  const overlay = recordingWindow();
  const controller = new OverlayWindowController(overlay.window, () => null);
  controller.refreshPlacement();
  expect(overlay.visible()).toBe(false);
  controller.update({ kind: "arming" });
  await new Promise<void>(queueMicrotask);
  controller.refreshPlacement();
  expect(overlay.visible()).toBe(false);
});

test("repositioned chat remains opaque without another renderer size notification", () => {
  let area: Rect | null = { x: 0, y: 0, width: 325, height: 900 };
  const overlay = recordingWindow();
  const controller = new OverlayWindowController(overlay.window, () => null, () => area);
  controller.update({ kind: "idle" }, true);
  controller.fitChat(200);
  area = { x: 900, y: 0, width: 325, height: 900 };
  controller.refreshPlacement();
  expect(overlay.opacity()).toBe(1);
  expect(overlay.visible()).toBe(true);
  area = null;
  controller.refreshPlacement();
  expect(overlay.visible()).toBe(false);
  area = { x: 0, y: 0, width: 325, height: 900 };
  controller.refreshPlacement();
  expect(overlay.visible()).toBe(true);
  expect(overlay.opacity()).toBe(1);
});


test("Linux fallback stays on the selected display when the pointer moves, and preserves a usable caret", async () => {
  const area = { x: -1440, y: 30, width: 1440, height: 870 };
  screenNow.workArea = area;
  try {
    const overlay = recordingWindow();
    let caret: Rect | null = null;
    const controller = new OverlayWindowController(overlay.window, () => caret, undefined, linuxFallbackAnchor);
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(overlay.visible()).toBe(true));
    const first = controller.pillPlace;
    expect(first.pill.x).toBe(-719.5);
    controller.update({ kind: "idle" });
    screenNow.pointer = { x: -1300, y: 850 };
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(overlay.visible()).toBe(true));
    expect(controller.pillPlace).toEqual(first);
    controller.update({ kind: "idle" });
    caret = { x: -1200, y: 200, width: 1, height: 20 };
    controller.update({ kind: "arming" });
    await new Promise<void>(queueMicrotask);
    controller.update({ kind: "listening" });
    await vi.waitFor(() => expect(controller.pillPlace.pill.x).toBe(-1199.5));
    expect(overlay.ignoresMouse()).toBe(true);
  } finally {
    screenNow.workArea = workArea;
    screenNow.pointer = pointerAtRest;
  }
});


test("without a caret the pill shows at the pointer, and a caret known later cannot move it", () => {
  let caret: Rect | null = null;
  const overlay = recordingWindow();
  const controller = new OverlayWindowController(overlay.window, () => caret);
  controller.update({ kind: "arming" });
  expect(overlay.visible()).toBe(false);
  controller.update({ kind: "listening" });
  expect(overlay.visible()).toBe(true);
  const shown = { ...overlay.bounds() };
  expect(controller.pillPlace.pill.x).toBe(pointerAtRest.x + 0.5);
  caret = { x: 40, y: 40, width: 1, height: 20 };
  controller.update({ kind: "transcribing" });
  controller.refreshPlacement();
  expect(overlay.bounds()).toEqual(shown);
  expect(overlay.visible()).toBe(true);
});

test("a caret known later cannot change the saved placement or the chat opened from it", () => {
  let caret: Rect | null = null;
  const window = recordingWindow();
  const controller = new OverlayWindowController(window.window, () => caret);
  controller.update({ kind: "arming" });
  controller.update({ kind: "listening" });
  expect(window.visible()).toBe(true);
  const place = controller.pillPlace;
  const onScreenX = window.bounds().x + window.bounds().width / 2;
  expect(place.pill.x).toBe(pointerAtRest.x + 0.5);
  caret = { x: 40, y: 40, width: 1, height: 20 };
  expect(controller.pillPlace).toEqual(place);
  controller.update({ kind: "running", tool: "answer" }, true);
  controller.fitChat(180);
  controller.pointerOver(true);
  expect(window.bounds().x + (controller.chatPlacement?.pillX ?? -10000)).toBe(onScreenX);
  expect(window.visible()).toBe(true);
  expect(window.ignoresMouse()).toBe(false);
});

test("a pill shown without a caret still follows a later restriction and its recovery", () => {
  let area: Rect | null = workArea;
  const window = recordingWindow();
  const controller = new OverlayWindowController(window.window, () => null, () => area);
  controller.update({ kind: "arming" });
  controller.update({ kind: "listening" });
  expect(window.visible()).toBe(true);
  const shown = { ...window.bounds() };
  area = null;
  controller.refreshPlacement();
  expect(window.visible()).toBe(false);
  area = workArea;
  controller.refreshPlacement();
  expect(window.visible()).toBe(true);
  expect(window.bounds()).toEqual(shown);
});

/** The pill's place is found with the hold's target (`TargetWindows`): until it is, the overlay and its
 * page see the hold as arming, as every hold is for its first `minimumHoldDuration`. A hold that ended
 * shows at once: it has nothing to place. Unplaced, the dictation's own phase passes as it is. */
test("a hold still being placed shows as arming; a hold that ended, or one placed, shows as it is", () => {
  const holding: Phase[] = [{ kind: "listening" }, { kind: "transcribing" }, { kind: "retrying", message: "Trying again." }, { kind: "running", tool: null }, { kind: "arming" }];
  const ended: Phase[] = [{ kind: "idle" }, { kind: "failed", message: "Failed." }, { kind: "notPasted", message: "Couldn't paste.", text: "Hello." }];
  for (const phase of holding) expect(shownPhase(phase, true)).toEqual({ kind: "arming" });
  for (const phase of ended) expect(shownPhase(phase, true)).toBe(phase);
  for (const phase of [...holding, ...ended]) expect(shownPhase(phase, false)).toBe(phase);
});

/** Restart to Update and quit close the overlay window while a hold's phase or place may still arrive. */
test("a closed overlay window ignores every later update", () => {
  const overlay = recordingWindow();
  let destroyed = false;
  const controller = new OverlayWindowController({ ...overlay.window, isDestroyed: () => destroyed } as typeof overlay.window, () => null);
  destroyed = true;
  controller.update({ kind: "arming" });
  controller.update({ kind: "listening" });
  controller.update({ kind: "idle" }, true);
  expect(overlay.visible()).toBe(false);
  expect(overlay.bounds()).toEqual(recordingWindow().bounds());
});

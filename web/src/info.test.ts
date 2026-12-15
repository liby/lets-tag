import { expect, it, onTestFinished, vi } from "vitest";
import { info } from "./info.ts";

function mountNote() {
  const button = document.createElement("button");
  const note = info(button, "sample");
  document.body.append(button, note);
  onTestFinished(() => {
    button.remove();
    note.remove();
  });
  return { button, note };
}

it("keeps the note closed when focus returns from its link", () => {
  const { button, note } = mountNote();
  const link = document.createElement("a");
  note.append(link);
  vi.spyOn(button, "matches").mockImplementation((selector) => selector === ":focus-visible");
  button.dispatchEvent(new FocusEvent("focus", { relatedTarget: link }));
  expect(button.getAttribute("aria-expanded")).toBe("false");
});

it("lets the pointer cross to the note and pins a hover-open note on the first click", () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const { button, note } = mountNote();
  const move = (node: HTMLElement, event: string) => node.dispatchEvent(new PointerEvent(event, { pointerType: "mouse" }));
  const expanded = () => button.getAttribute("aria-expanded");
  move(button, "pointerenter");
  vi.advanceTimersByTime(119);
  expect(expanded()).toBe("false");
  vi.advanceTimersByTime(1);
  expect(expanded()).toBe("true");
  move(button, "pointerleave");
  vi.advanceTimersByTime(200);
  move(note, "pointerenter");
  vi.advanceTimersByTime(250);
  expect(expanded()).toBe("true");
  move(note, "pointerleave");
  vi.advanceTimersByTime(249);
  expect(expanded()).toBe("true");
  vi.advanceTimersByTime(1);
  expect(expanded()).toBe("false");

  move(button, "pointerenter");
  vi.advanceTimersByTime(120);
  button.click();
  move(button, "pointerleave");
  vi.advanceTimersByTime(250);
  expect(expanded()).toBe("true");
  button.click();
  expect(expanded()).toBe("false");
});

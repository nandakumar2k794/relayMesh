/** Pure scene-navigation logic for Presentation Mode. */

export const AUTO_ADVANCE_MS = 12000;

export interface PresentationState {
  index: number;
  playing: boolean;
}

export type PresentationAction =
  | { type: "next" }
  | { type: "prev" }
  | { type: "toggle" }
  | { type: "goto"; index: number }
  | { type: "tick" };

export function initialState(): PresentationState {
  return { index: 0, playing: true };
}

export function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), count - 1);
}

/** Manual navigation never wraps. The auto-advance tick stops (pauses) on the last scene. */
export function reduce(state: PresentationState, action: PresentationAction, count: number): PresentationState {
  const last = count - 1;
  switch (action.type) {
    case "next":
      return { ...state, index: clampIndex(state.index + 1, count) };
    case "prev":
      return { ...state, index: clampIndex(state.index - 1, count) };
    case "goto":
      return { ...state, index: clampIndex(action.index, count) };
    case "toggle":
      // Pressing play on the last scene restarts from the first.
      if (!state.playing && state.index >= last) return { index: 0, playing: true };
      return { ...state, playing: !state.playing };
    case "tick":
      if (!state.playing) return state;
      if (state.index >= last) return { ...state, playing: false };
      return { ...state, index: state.index + 1 };
  }
}

/** Progress as a fraction 0..1 where the first scene is 1/count. */
export function progressFraction(index: number, count: number): number {
  return count <= 0 ? 0 : (clampIndex(index, count) + 1) / count;
}

export function keyToAction(key: string): PresentationAction | "exit" | null {
  switch (key) {
    case "ArrowRight":
      return { type: "next" };
    case "ArrowLeft":
      return { type: "prev" };
    case " ":
    case "Spacebar":
      return { type: "toggle" };
    case "Escape":
      return "exit";
    default:
      return null;
  }
}

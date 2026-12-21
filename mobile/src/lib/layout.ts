/**
 * Window layout for phones that change size while the app is open.
 * iPhone Duo's inner display is wide enough for a project list beside a chat;
 * the outer display stays a single column. Decide from the current window,
 * not from a device name, so Split View and rotation keep working.
 */

export const SPLIT_MIN_WIDTH = 700
export const SPLIT_SIDEBAR_MIN = 280
export const SPLIT_SIDEBAR_MAX = 340
export const SPLIT_DETAIL_MIN = 360

export function usesSplitLayout(width: number): boolean {
  // The outer display in landscape is wide enough to cross a phone breakpoint
  // and still too short for a usable chat beside the list.
  return width >= SPLIT_MIN_WIDTH && width - splitSidebarWidth(width) >= SPLIT_DETAIL_MIN
}

export function splitSidebarWidth(width: number): number {
  return Math.round(Math.min(SPLIT_SIDEBAR_MAX, Math.max(SPLIT_SIDEBAR_MIN, width * 0.36)))
}

export function horizontalContentInset(
  insets: { left: number; right: number },
  gutter: number,
): { paddingLeft: number; paddingRight: number } {
  // Duo safe areas are often unequal: the status bar and camera sit on one
  // side, so each edge keeps its own inset instead of mirroring the other.
  return {
    paddingLeft: insets.left + gutter,
    paddingRight: insets.right + gutter,
  }
}

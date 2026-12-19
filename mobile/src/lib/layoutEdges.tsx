import React, { createContext, useContext, type ReactNode } from "react"

export interface LayoutEdges {
  /** Apply the window's leading safe-area inset. */
  left: boolean
  /** Apply the window's trailing safe-area inset. */
  right: boolean
}

const LayoutEdgesContext = createContext<LayoutEdges>({ left: true, right: true })

export function LayoutEdgesProvider({ value, children }: { value: LayoutEdges; children: ReactNode }) {
  return <LayoutEdgesContext.Provider value={value}>{children}</LayoutEdgesContext.Provider>
}

export function useLayoutEdges(): LayoutEdges {
  return useContext(LayoutEdgesContext)
}

/** Window insets that this pane actually overlaps. */
export function paneInsets(
  insets: { left: number; right: number },
  edges: LayoutEdges,
): { left: number; right: number } {
  return {
    left: edges.left ? insets.left : 0,
    right: edges.right ? insets.right : 0,
  }
}

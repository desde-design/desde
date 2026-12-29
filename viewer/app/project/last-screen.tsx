"use client"

import { createContext, useContext, useState, type ReactNode } from "react"

interface LastScreen {
  /** The page of the prototype the reader was on, as `pagePath` gives it. */
  read(): string | null
  write(path: string): void
}

function createLastScreen(): LastScreen {
  let last: string | null = null
  return {
    read: () => last,
    write: (path) => {
      last = path
    },
  }
}

const Context = createContext<LastScreen | null>(null)

/**
 * Remembers which screen of a project's prototype the reader is on.
 *
 * It sits in the layout, above everything a project's links can show, so it
 * outlives the frame: unpushed work, a build, a newer build and another branch
 * all open on the same screen (X32).
 */
export function LastScreenProvider({ children }: { children: ReactNode }) {
  const [screen] = useState(createLastScreen)
  return <Context value={screen}>{children}</Context>
}

export function useLastScreen(): LastScreen {
  const [alone] = useState(createLastScreen)
  return useContext(Context) ?? alone
}

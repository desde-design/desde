import { randomInt } from "node:crypto"

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
const ID = /^[a-z0-9]{16}$/
const LABEL = /^wv-([a-z0-9]{16})$/

/** 16 letters and digits: about 82 bits, so it can't be guessed. */
export function newVersionId(): string {
  return Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")
}

export function isVersionId(value: string): boolean {
  return ID.test(value)
}

/** The host name label a working version is served on: `wv-<id>.<serve domain>`. */
export function versionLabel(id: string): string {
  return `wv-${id}`
}

export function versionIdFromLabel(label: string): string | null {
  return LABEL.exec(label)?.[1] ?? null
}

/**
 * Named by id and not by branch. In one git repo a ref called `feature` makes
 * `feature/x` impossible, and working versions of finished branches stay.
 */
export function liveRef(userId: string, versionId: string): string {
  return `refs/desde/live/${userId}/${versionId}`
}

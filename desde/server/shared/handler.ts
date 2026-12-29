import type { RequestHandler } from "express"

/** What answers one address. `Vary` names the parts of the address that vary, such as "id". */
export type Handler<Vary extends string = never> = RequestHandler<Record<Vary, string>>

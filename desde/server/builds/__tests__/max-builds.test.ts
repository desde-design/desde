import { afterEach, describe, expect, it, vi } from "vitest"
import * as os from "node:os"
import { maxBuildsAtOnce } from "../build-queue"
import { defaultMemoryBudget } from "../../serve/process-memory"

vi.mock("node:os", async (real) => ({ ...(await real<typeof os>()), totalmem: vi.fn() }))

const GB = 1024 ** 3
const server = (machine: number, container = 0) => {
  vi.mocked(os.totalmem).mockReturnValue(machine)
  vi.spyOn(process, "constrainedMemory").mockReturnValue(container)
}

describe("how many builds run at once", () => {
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ["a 16 GB server", 16 * GB, 0, 2],
    // Linux reports a little less than what was bought: the kernel keeps some.
    ["an 8 GB server", 7.75 * GB, 0, 2],
    ["a 4 GB server", 4 * GB, 0, 1],
    ["a 4 GB container on a 16 GB machine", 16 * GB, 4 * GB, 1],
    ["an 8 GB container on a 16 GB machine", 16 * GB, 8 * GB, 2],
    ["a container with no limit of its own", 16 * GB, 2 ** 63, 2],
  ])("%s", (_name, machine, container, builds) => {
    server(machine, container)
    expect(maxBuildsAtOnce()).toBe(builds)
  })

  it("reads the same memory the running prototypes share", () => {
    server(16 * GB, 4 * GB)
    expect(defaultMemoryBudget()).toBe(2 * GB)
  })
})

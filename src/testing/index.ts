/**
 * @zapier/zapier-durable/testing
 *
 * Test/dev helpers: in-memory client adapter and runner-agnostic contract
 * suites for verifying custom `DurableClient` / `DueExecutionSource` adapters.
 *
 * Core semantic suites (`durableClientContractCases`,
 * `dueExecutionSourceContractCases`) cover the required library contract.
 * Opt-in compatibility suites (`zapierClientCompatibilityCases`,
 * `zapierDueSourceCompatibilityCases`) check stricter hosted-runner rules.
 *
 * No Node-specific imports, so this subpath stays usable in isolates and tests
 * while keeping the package root focused on definition + caller concerns.
 */

export { MemoryClient } from "../clients/memory";
export {
  durableClientContractCases,
  dueExecutionSourceContractCases,
  zapierClientCompatibilityCases,
  zapierDueSourceCompatibilityCases,
} from "./contract";
export type {
  DurableContractClock,
  DurableContractCase,
  DurableClientContractOptions,
  DueExecutionSourceContractOptions,
} from "./contract";

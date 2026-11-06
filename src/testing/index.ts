/**
 * @zapier/zapier-durable/testing
 *
 * Test/dev helpers: in-memory client adapter.
 *
 * MemoryClient has no Node-specific imports but is not part of the
 * production caller API. It belongs in a dedicated subpath so the
 * root stays focused on definition + caller concerns.
 */

export { MemoryClient } from "../clients/memory";

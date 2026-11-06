/**
 * Entry point for defining durable executions.
 */

import type { DurableContext, Clock } from "./context";
import type {
  DurableResult,
  DurableDefinition,
  RunTickOptions,
} from "./runner";
import type { DurableClient } from "./types";
import type { SchemaLike } from "./schema";
import { runTick } from "./runner";
import { getConfig, createClient } from "./config";

// Re-export DurableDefinition for external use
export type { DurableDefinition, DurableResult };

/**
 * Options for defining a durable execution.
 */
export interface DefineDurableOptions<
  TInput extends Record<string, unknown>,
  TOutput,
> {
  /** Unique name for this durable type */
  name: string;
  /** Optional description */
  description?: string;
  /**
   * Optional zod schema for the input, from any zod version. Types `input` in
   * `run`. Checked only on a direct call with an input object, never when a
   * run starts by execution id, and `run` gets the input as passed: parse it
   * in `run` when you need validation, defaults or transforms.
   */
  inputSchema?: SchemaLike<TInput>;
  /** Optional zod schema for output validation, from any zod version */
  outputSchema?: SchemaLike<TOutput>;
  /** The execution function */
  run: (ctx: DurableContext, input: TInput) => Promise<TOutput>;
}

/**
 * Options for calling a durable (second argument). All fields are optional;
 * client defaults to createClient().
 */
export interface DurableCallOptions {
  client?: DurableClient;
  logging?: boolean;
  guardEnabled?: boolean;
  settleDelayMs?: number;
  /** Clock used by runTick. If `client` is omitted, this clock is also
   *  forwarded to the default local client so wait/callback expiry stay
   *  in sync. If you pass an explicit `client`, construct it with the same
   *  clock instance. */
  clock?: Clock;
  inbox?: string;
  idempotencyKey?: string;
  leaseToken?: string;
}

/**
 * A callable durable that can be invoked directly.
 *
 * Pass an object as the first argument to start a new execution.
 * Pass a string (execution ID) to resume an existing one.
 */
export interface CallableDurable<
  TInput extends Record<string, unknown>,
  TOutput,
> extends DurableDefinition<TInput, TOutput> {
  (
    input: TInput,
    options?: DurableCallOptions,
  ): Promise<DurableResult<TOutput>>;
  (
    executionId: string,
    options?: DurableCallOptions,
  ): Promise<DurableResult<TOutput>>;
}

/**
 * Define a durable execution.
 *
 * Supports two call signatures:
 * - defineDurable({ name, inputSchema?, run, outputSchema?, description? }) - Object form, preferred
 * - defineDurable(name, run) - Positional form
 *
 * Returns a callable that can be invoked directly:
 *   const myDurable = defineDurable({ name: "my-durable", inputSchema, run: async (ctx, input) => {...} });
 *   const result = await myDurable({ userId: "123" });
 *
 * @example
 * // Object form. The input type comes from inputSchema.
 * const myDurable = defineDurable({
 *   name: "my-durable",
 *   inputSchema: z.object({ userId: z.string() }),
 *   run: async (ctx, input) => {
 *     const data = await ctx.step("fetch", async () => {...});
 *     return data;
 *   },
 * });
 * const result = await myDurable({ userId: "123" });
 *
 * @example
 * // Resume an existing execution
 * const result = await myDurable("exec-abc");
 *
 * @example
 * // Positional form. Pass the input type as a type argument.
 * const myDurable = defineDurable<{ userId: string }>("my-durable", async (ctx, input) => {
 *   const data = await ctx.step("fetch", async () => {...});
 *   return data;
 * });
 */
export function defineDurable<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
>(
  name: string,
  run: (ctx: DurableContext, input: TInput) => Promise<TOutput>,
): CallableDurable<TInput, TOutput>;
export function defineDurable<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
>(
  options: DefineDurableOptions<TInput, TOutput>,
): CallableDurable<TInput, TOutput>;
export function defineDurable<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput = unknown,
>(
  nameOrOptions: string | DefineDurableOptions<TInput, TOutput>,
  runFn?: (ctx: DurableContext, input: TInput) => Promise<TOutput>,
): CallableDurable<TInput, TOutput> {
  // Normalize arguments
  let definition: DurableDefinition<TInput, TOutput>;
  let inputSchema: SchemaLike<TInput> | undefined;
  let outputSchema: SchemaLike<TOutput> | undefined;

  if (typeof nameOrOptions === "string") {
    definition = {
      name: nameOrOptions,
      run: runFn!,
    };
  } else {
    definition = {
      name: nameOrOptions.name,
      description: nameOrOptions.description,
      run: nameOrOptions.run,
    };
    inputSchema = nameOrOptions.inputSchema;
    outputSchema = nameOrOptions.outputSchema;
  }

  // Create the callable function
  const callable = async (
    inputOrExecutionId: TInput | string,
    options?: DurableCallOptions,
  ): Promise<DurableResult<TOutput>> => {
    const opts = options ?? {};
    const config = getConfig();
    const client =
      opts.client ?? createClient(undefined, { clock: opts.clock });

    const tickOptions: RunTickOptions = {
      client,
      logging: opts.logging ?? config.logging,
      guardEnabled: opts.guardEnabled ?? config.guardEnabled,
      settleDelayMs: opts.settleDelayMs,
      clock: opts.clock,
      inbox: opts.inbox,
      idempotencyKey: opts.idempotencyKey,
      leaseToken: opts.leaseToken,
    };

    if (typeof inputOrExecutionId === "string") {
      tickOptions.executionId = inputOrExecutionId;
    } else {
      if (inputSchema) {
        inputSchema.parse(inputOrExecutionId);
      }
      tickOptions.input = inputOrExecutionId;
    }

    const result = await runTick(definition, tickOptions);

    // Validate output if schema provided and execution completed
    if (outputSchema && result.done && result.result !== undefined) {
      outputSchema.parse(result.result);
    }

    return result;
  };

  // Attach definition properties to the callable
  // Note: 'name' is read-only on functions, so we use defineProperty
  Object.defineProperty(callable, "name", {
    value: definition.name,
    writable: false,
    configurable: true,
  });
  if (definition.description) {
    Object.defineProperty(callable, "description", {
      value: definition.description,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(callable, "run", {
    value: definition.run,
    writable: true,
    configurable: true,
  });

  return callable as CallableDurable<TInput, TOutput>;
}

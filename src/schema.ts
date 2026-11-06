/**
 * Types for the schema options: defineDurable's `inputSchema` and
 * `outputSchema`, a step's `outputSchema`, and a callback's `payloadSchema`.
 *
 * A workflow brings its own zod, often a different version from this
 * package's. So these are typed by the members the package uses, not as
 * zod's own classes, and a schema from any zod version fits.
 */

/** A schema, as far as this package needs one: a value with `parse`. */
export interface SchemaLike<T> {
  // A property, not a method, so the parameter is checked strictly: parse is
  // called with whatever input arrives, so a parse that only takes a string
  // (JSON.parse) must not fit.
  parse: (data: unknown) => T;
}

/**
 * A schema that can also describe itself as JSON Schema. A callback sends that
 * JSON Schema to the server, which checks each delivered payload against it.
 * Zod has `toJSONSchema` on schemas from 4.2; zod 3 does not.
 */
export interface SchemaLikeWithJsonSchema<T> extends SchemaLike<T> {
  toJSONSchema: () => object;
}

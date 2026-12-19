// The Studio commands as the main PM's typed tools (bin/anvil-mcp): one studio_<command> tool per registry command, with its
// description and its input schema turned from the registry's JSON schema into zod. Read straight from the registry, so the
// PM's tool list never waits for the server. Only the parts of JSON schema the registry uses are known: object, string,
// number, integer, boolean, enum, anyOf, array (items, minItems, maxItems), additionalProperties as a map, and optional fields.
import { catalog } from "./registry.mjs";

export const PREFIX = "studio_";

/**
 * One JSON schema as a zod type, with z the zod the MCP server uses. A field not in required is made optional by
 * toZodShape, not here. An unknown type throws, so a new command with a schema this does not know is caught by the tests.
 */
export function toZod(schema, z) {
  if (!schema || typeof schema !== "object") throw new Error("schema must be an object");
  let t;
  if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.every((v) => typeof v === "string")) {
    t = z.enum(schema.enum);
  } else if (Array.isArray(schema.anyOf)) {
    // Items of mixed types, like a gradient stop's [offset, color]. Not a zod tuple: its JSON schema is not one every model takes.
    t = z.union(schema.anyOf.map((s) => toZod(s, z)));
  } else if (schema.type === "string") {
    t = z.string();
  } else if (schema.type === "number") {
    t = z.number();
  } else if (schema.type === "integer") {
    t = z.number().int();
  } else if (schema.type === "boolean") {
    t = z.boolean();
  } else if (schema.type === "array") {
    t = z.array(schema.items ? toZod(schema.items, z) : z.any());
    if (Number.isInteger(schema.minItems)) t = t.min(schema.minItems);
    if (Number.isInteger(schema.maxItems)) t = t.max(schema.maxItems);
  } else if (schema.type === "object") {
    if (schema.properties && Object.keys(schema.properties).length) {
      t = z.object(toZodShape(schema, z));
      t = schema.additionalProperties === false ? t.strict() : t;
    } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      // A map, like web_set_style's styles: any key, each value of the given type.
      t = z.record(toZod(schema.additionalProperties, z));
    } else {
      t = z.object({}).strict();
    }
  } else {
    throw new Error(`unknown schema type ${JSON.stringify(schema.type)}`);
  }
  return typeof schema.description === "string" && schema.description ? t.describe(schema.description) : t;
}

/** An object schema's properties as a zod shape (what registerTool takes): the fields not in required are optional. */
export function toZodShape(schema, z) {
  const required = new Set(schema.required || []);
  const shape = {};
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    const t = toZod(prop, z);
    shape[key] = required.has(key) ? t : t.optional();
  }
  return shape;
}

/** Every Studio command as a tool: { name: "studio_<command>", command, description, inputSchema (a zod shape) }. */
export function studioTools(z) {
  return catalog().map((a) => ({
    name: PREFIX + a.name,
    command: a.name,
    description: a.description,
    inputSchema: toZodShape(a.input_schema, z),
  }));
}

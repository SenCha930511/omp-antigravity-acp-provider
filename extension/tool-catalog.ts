import type { Tool } from "@earendil-works/pi-ai";
import { balancedClosingLine, ompToolCatalog } from "./tool-routing.ts";

interface CatalogProperty {
  description?: string;
  nested?: Map<string, CatalogProperty>;
}

interface CatalogTool {
  description?: string;
  parameters: Map<string, CatalogProperty>;
}

function commentText(lines: readonly string[]): string | undefined {
  const text = lines.join("\n").trimEnd();
  return text.trim() ? text : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function propertyName(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}

function parseObjectBody(lines: readonly string[]): Map<string, CatalogProperty> {
  const root = new Map<string, CatalogProperty>();
  const stack = [root];
  let pending: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("//")) {
      pending.push(line.slice(2).replace(/^ /, ""));
      continue;
    }
    if (line.startsWith("}")) {
      if (stack.length > 1) stack.pop();
      pending = [];
      continue;
    }
    const match = /^([A-Za-z_$][\w$]*|"(?:[^"\\]|\\.)*")(?:\?)?\s*:\s*(.*)$/.exec(line);
    if (!match) {
      pending = [];
      continue;
    }
    const property: CatalogProperty = {};
    const description = commentText(pending);
    if (description) property.description = description;
    pending = [];
    stack[stack.length - 1]!.set(propertyName(match[1]!), property);
    if (/\{\s*$/.test(match[2]!)) {
      const nested = new Map<string, CatalogProperty>();
      property.nested = nested;
      stack.push(nested);
    }
  }
  return root;
}

function parseCatalog(block: string): Map<string, CatalogTool> {
  const lines = block.split("\n");
  const tools = new Map<string, CatalogTool>();
  let pending: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (!line) {
      if (pending.length > 0) pending.push("");
      continue;
    }
    if (line.startsWith("//")) {
      pending.push(line.slice(2).replace(/^ /, ""));
      continue;
    }
    const match = /^type\s+([A-Za-z_$][\w$]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const tool: CatalogTool = { parameters: new Map() };
    const description = commentText(pending);
    if (description) tool.description = description;
    pending = [];
    if (match[2]!.includes("{")) {
      const closing = balancedClosingLine(lines, index);
      if (closing !== undefined) {
        tool.parameters = parseObjectBody(lines.slice(index + 1, closing));
        index = closing;
      }
    }
    tools.set(match[1]!, tool);
  }
  return tools;
}

function mergeObject(schema: Record<string, unknown>, catalog: Map<string, CatalogProperty>): Record<string, unknown> {
  const properties = schema.properties;
  if (!isPlainObject(properties)) return schema;
  let nextProperties: Record<string, unknown> | undefined;
  for (const [name, entry] of catalog) {
    if (!Object.hasOwn(properties, name)) continue;
    const current = properties[name];
    const next = mergeProperty(current, entry);
    if (next === current) continue;
    if (!nextProperties) nextProperties = { ...properties };
    nextProperties[name] = next;
  }
  return nextProperties ? { ...schema, properties: nextProperties } : schema;
}

function mergeProperty(schema: unknown, entry: CatalogProperty): unknown {
  if (!isPlainObject(schema)) return schema;
  let next = schema;
  if (entry.description && !(typeof next.description === "string" && next.description.trim())) {
    next = { ...next, description: entry.description };
  }
  if (!entry.nested) return next;
  if (isPlainObject(next.items)) {
    const items = mergeObject(next.items, entry.nested);
    if (items !== next.items) next = { ...next, items };
    return next;
  }
  if (isPlainObject(next.properties)) {
    return mergeObject(next, entry.nested);
  }
  for (const key of ["anyOf", "oneOf", "prefixItems"] as const) {
    const variants = next[key];
    if (!Array.isArray(variants)) continue;
    const index = variants.findIndex(variant => isPlainObject(variant) && isPlainObject(variant.properties));
    if (index < 0) continue;
    const variant = variants[index];
    if (!isPlainObject(variant)) return next;
    const merged = mergeObject(variant, entry.nested);
    if (merged !== variant) {
      const nextVariants = [...variants];
      nextVariants[index] = merged;
      next = { ...next, [key]: nextVariants };
    }
    return next;
  }
  return next;
}

function restoreTool(tool: Tool, entry: CatalogTool): Tool {
  const currentDescription = tool.description ?? "";
  const description = currentDescription.trim() ? currentDescription : entry.description ?? tool.description;
  const parameters = isPlainObject(tool.parameters) ? mergeObject(tool.parameters, entry.parameters) : tool.parameters;
  if (description === tool.description && parameters === tool.parameters) return tool;
  return { ...tool, description, parameters };
}

function wireName(tool: { name: string }): string {
  const custom = Reflect.get(tool, "customWireName");
  return typeof custom === "string" && custom.trim() ? custom : tool.name;
}

let cachedCatalog: { instructions: string; catalog: Map<string, CatalogTool> } | undefined;

function catalogFor(instructions: string): Map<string, CatalogTool> {
  if (cachedCatalog?.instructions === instructions) return cachedCatalog.catalog;
  let catalog: Map<string, CatalogTool>;
  try {
    const block = ompToolCatalog(instructions);
    catalog = block ? parseCatalog(block) : new Map();
  } catch {
    catalog = new Map();
  }
  cachedCatalog = { instructions, catalog };
  return catalog;
}

// OMP's inlineToolDescriptors catalog is stripped before ACP sees the system
// prompt, while OMP already pruned the provider tool schemas. Restore only the
// descriptions that are missing so the bridge serves the same documentation
// the model sees for native OMP tools.
export function restoreOmpToolDescriptions(tools: readonly Tool[], instructions: string | undefined): readonly Tool[] {
  if (!instructions || tools.length === 0 || !instructions.includes("namespace functions")) return tools;
  const catalog = catalogFor(instructions);
  if (catalog.size === 0) return tools;
  let changed = false;
  const restored = tools.map(tool => {
    const entry = catalog.get(wireName(tool)) ?? catalog.get(tool.name);
    if (!entry) return tool;
    const next = restoreTool(tool, entry);
    if (next !== tool) changed = true;
    return next;
  });
  return changed ? restored : tools;
}

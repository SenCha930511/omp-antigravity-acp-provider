import { types } from "node:util";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";

/** Only parsed JSON is valid Pi tool input; reject lossy/non-serializable values. */
export function isJsonObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !types.isProxy(value) && !Array.isArray(value) && isJsonValue(value, 0);
}

function isJsonValue(value: unknown, depth: number): value is JsonValue {
	if (depth > 100) return false;
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object" || types.isProxy(value)) return false;
	const array = Array.isArray(value);
	const prototype = Object.getPrototypeOf(value);
	if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
	const keys = Reflect.ownKeys(value);
	const size = array ? value.length : keys.length;
	if (array && keys.length !== size + 1) return false;
	for (let i = 0; i < size; i++) {
		const key = keys[i]!;
		if (typeof key !== "string" || (array && key !== String(i))) return false;
		const field = Object.getOwnPropertyDescriptor(value, key)!;
		if (!field.enumerable || !("value" in field) || !isJsonValue(field.value, depth + 1)) return false;
	}
	return true;
}

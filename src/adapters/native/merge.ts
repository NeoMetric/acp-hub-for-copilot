type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);

/** Arrays are joined without duplicates, objects merge recursively, and a later scalar wins. */
export function mergeInto(base: JsonObject, extra: JsonObject): JsonObject {
	const merged: JsonObject = { ...base };
	for (const [key, value] of Object.entries(extra)) {
		const current = merged[key];
		if (Array.isArray(current) && Array.isArray(value)) {
			merged[key] = [...current, ...value.filter(item => !current.includes(item))];
		} else if (isObject(current) && isObject(value)) {
			merged[key] = mergeInto(current, value);
		} else {
			merged[key] = value;
		}
	}
	return merged;
}

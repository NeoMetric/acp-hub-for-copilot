type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);

function copyOf<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map(copyOf) as T;
	}
	if (isObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyOf(item)])) as T;
	}
	return value;
}

/**
 * Arrays are joined without duplicates, objects merge recursively, and a later scalar wins.
 * The result shares no structure with either input.
 */
export function mergeInto(base: JsonObject, extra: JsonObject): JsonObject {
	const merged: JsonObject = copyOf(base);
	for (const [key, value] of Object.entries(extra)) {
		const current = merged[key];
		if (Array.isArray(current) && Array.isArray(value)) {
			merged[key] = [...current, ...copyOf(value).filter(item => !current.includes(item))];
		} else if (isObject(current) && isObject(value)) {
			merged[key] = mergeInto(current, value);
		} else {
			merged[key] = copyOf(value);
		}
	}
	return merged;
}

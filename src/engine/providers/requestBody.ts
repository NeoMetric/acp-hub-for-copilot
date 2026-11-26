/** The text with every occurrence of the key replaced, so a key never reaches a log or an error message. */
export function redactKey(text: string, key: string | undefined): string {
	return key ? text.split(key).join('[redacted]') : text;
}

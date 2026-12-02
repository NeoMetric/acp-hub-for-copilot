/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { registryAgentOf } from '../../core/registry';
import type { ToolCatalogueSpec, ToolGroupSpec } from '../../core/vendors';

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

export function catalogueOf(typeId: string): ToolCatalogueSpec | undefined {
	return registryAgentOf(typeId)?.tools;
}

export function groupState(group: ToolGroupSpec): 'required' | 'switchable' | 'readOnly' {
	if (group.required) {
		return 'required';
	}
	return group.off ? 'switchable' : 'readOnly';
}

/** Objects merge recursively, arrays join without duplicates, and for anything else the later value wins. */
export function deepMerge(base: JsonObject, extra: JsonObject): JsonObject {
	const merged: JsonObject = { ...base };
	for (const [key, value] of Object.entries(extra)) {
		const current = merged[key];
		if (Array.isArray(current) && Array.isArray(value)) {
			merged[key] = [...current, ...value.filter(item => !current.includes(item))];
		} else if (isObject(current) && isObject(value)) {
			merged[key] = deepMerge(current, value);
		} else {
			merged[key] = value;
		}
	}
	return merged;
}

function fillId(value: unknown, id: string): unknown {
	if (typeof value === 'string') {
		return value.replaceAll('{id}', id);
	}
	if (Array.isArray(value)) {
		return value.map(item => fillId(item, id));
	}
	if (isObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.replaceAll('{id}', id), fillId(item, id)]));
	}
	return value;
}

/** The one fragment that switches off the given groups and apps; required, read-only and unknown groups are skipped. */
export function offFragment(catalogue: ToolCatalogueSpec, offGroups: readonly string[], offApps: readonly string[]): JsonObject {
	let fragment: JsonObject = {};
	for (const group of catalogue.groups) {
		if (offGroups.includes(group.id) && groupState(group) === 'switchable' && group.off) {
			fragment = deepMerge(fragment, group.off);
		}
	}
	if (catalogue.apps) {
		for (const appId of offApps) {
			fragment = deepMerge(fragment, fillId(catalogue.apps.off, appId) as JsonObject);
		}
	}
	return fragment;
}

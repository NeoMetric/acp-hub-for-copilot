/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/** The context window of each model, as the agents report it while they run. */
export class ContextWindows {
	private readonly sizes = new Map<string, number>();

	/** Keeps the size of a model's window; true when it differs from what was known. */
	learn(model: string, size: number): boolean {
		if (this.sizes.get(model) === size) {
			return false;
		}
		this.sizes.set(model, size);
		return true;
	}

	of(model: string): number | undefined {
		return this.sizes.get(model);
	}
}

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) NeoMetric. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { RunContentBlockWire } from '../http/wire';
import type { Message } from './protocol';

interface Attachment {
	type?: string;
	label?: string;
	uri?: string;
	data?: string;
	contentType?: string;
	modelRepresentation?: string;
}

/** The prompt a user's message makes: its text, then the attachments the agent can read. */
export function promptOf(message: Message): RunContentBlockWire[] {
	const blocks: RunContentBlockWire[] = [{ type: 'text', text: message.text }];
	for (const attachment of (message.attachments ?? []) as Attachment[]) {
		const label = attachment.label ?? '';
		switch (attachment.type) {
			case 'resource':
				if (attachment.uri) {
					blocks.push({ type: 'resource_link', uri: attachment.uri, name: label });
				}
				break;
			case 'embeddedResource':
				if (attachment.data !== undefined && attachment.contentType?.startsWith('text/')) {
					blocks.push({ type: 'resource', resource: { uri: label, text: Buffer.from(attachment.data, 'base64').toString('utf8'), mimeType: attachment.contentType } });
				} else if (attachment.data !== undefined && attachment.contentType?.startsWith('image/')) {
					blocks.push({ type: 'image', data: attachment.data, mimeType: attachment.contentType });
				}
				break;
			case 'simple':
				blocks.push({ type: 'text', text: attachment.modelRepresentation ?? label });
				break;
		}
	}
	return blocks;
}

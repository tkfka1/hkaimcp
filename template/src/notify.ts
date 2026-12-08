import type { DatabaseSync } from 'node:sqlite';
import type { AddressPolicy, EventDefinition, PostOptions } from 'hkaimcp';
import { createNotifier, sqliteNotifyStore } from 'hkaimcp/notify';

/** Events this service emits. Agents subscribe to these names (OpenAI dots) or poll them (Meta Muse). */
export const EVENTS: EventDefinition[] = [
  {
    name: 'note.created',
    description: 'A note was added.',
    payloadSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, type: { const: 'note.created' }, noteId: { type: 'string' }, title: { type: 'string' } },
      required: ['id', 'type', 'noteId'],
    },
  },
  {
    name: 'note.deleted',
    description: 'A note was deleted.',
    payloadSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, type: { const: 'note.deleted' }, noteId: { type: 'string' }, title: { type: 'string' } },
      required: ['id', 'type', 'noteId'],
    },
  },
];

/**
 * This template has one owner. A service with several users, bots or profiles passes each one's id instead,
 * and every notification, target and unread event stays separate per owner.
 */
export const OWNER = 'owner';

export function createAppNotifier(db: DatabaseSync, options: { serviceName: string; policy: AddressPolicy; post?: PostOptions }) {
  return createNotifier({
    store: sqliteNotifyStore(db),
    events: EVENTS,
    serviceName: options.serviceName,
    policy: options.policy,
    ...(options.post && { post: options.post }),
  });
}

export { describeError, MANUAL_PROVIDERS, type ManualProvider, type Notifier } from 'hkaimcp/notify';

/**
 * MCP tools for notifications, with the names and inputs Grok Bot routines already use on kongroo-dot and hkwallet.
 * Needs the peer dependencies `@modelcontextprotocol/sdk` and `zod`.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { HkaimcpError } from '../errors.ts';
import { EVENTS_ERROR, EVENTS_EXTENSION, usesFinalEvents, VERIFICATION_FAILED } from '../events/index.ts';
import { describeError, MANUAL_PROVIDERS, type Notifier } from '../notify/notifier.ts';
import type { NotifyEvent } from '../notify/store.ts';

export interface NotificationToolContext {
  /** Whose notifications these are (bot, profile, user…). */
  owner: string;
  /** This connection, for MCP events subscriptions: e.g. `grant:<id>` or `key:<id>`. */
  subscriber: string;
  /** Register the read tools and `events/*`. Default true. */
  read?: boolean;
  /** Register the tools that change setup. Default true. */
  write?: boolean;
  /**
   * Called when this connection calls list_unread_activity: an app without webhooks (Meta Muse) is checking. Keep the
   * time to show the owner that polling works (see `pollRequest`). Errors are ignored.
   */
  onPoll?: () => unknown;
  /**
   * Which events list_unread_activity gives this connection, on top of the `types` it asks for (e.g. leave out the
   * event that says this app connected). Events left out still count as read for this connection.
   */
  unreadFilter?: (event: NotifyEvent) => boolean;
}

/** Add to your server instructions so agents know the setup order. */
export const NOTIFICATION_INSTRUCTIONS = [
  'Notifications: call get_notification_webhook first.',
  'Grok Bot: create a routine that runs when a webhook fires, call prepare_grok_webhook with its POST URL, pass senderSecret to the routine’s set_sender_secret (never show it in chat), then call test_notification_webhook with provider grok and the replacementId.',
  'Paseo Hub or another Bearer trigger: call set_notification_webhook with its URL and key, then test_notification_webhook.',
  'MCP events clients (OpenAI dots) use events/list and events/subscribe.',
  'Scheduled tasks without webhooks (Meta Muse): call list_unread_activity on each run.',
].join(' ');

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function run(name: string, body: () => unknown): Promise<Result> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await body()) }] };
  } catch (error) {
    const message = describeError(error);
    if (!message) console.error('hkaimcp: MCP tool failed', name, error);
    return { isError: true, content: [{ type: 'text', text: message ?? 'Service error' }] };
  }
}

const readOnly = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const external = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

/** Register the notification tools and the MCP events methods on a server, for one owner and connection. */
export function registerNotificationTools(server: McpServer, notifier: Notifier, context: NotificationToolContext): void {
  const { owner, subscriber } = context;
  const provider = z.enum(MANUAL_PROVIDERS);
  const targetId = z.string().max(200).optional().describe('A target id from get_notification_webhook, instead of provider.');

  if (context.read ?? true) {
    server.registerTool(
      'get_notification_webhook',
      { description: 'Show where notifications go, whether each target passed its test, and the event names.', annotations: readOnly },
      () => run('get_notification_webhook', () => notifier.status(owner)),
    );
    server.registerTool(
      'list_unread_activity',
      {
        description:
          'New events for this connection, oldest first. Each connection keeps its own place: every event comes once, and another app reading does not hide it from you. types limits the result to some event names (see get_notification_webhook). markRead=false leaves them unread for the owner elsewhere; this connection still gets each one once. For scheduled polling (Meta Muse).',
        inputSchema: {
          limit: z.number().int().min(1).max(100).optional(),
          markRead: z.boolean().optional(),
          types: z.array(z.string().max(100)).max(50).optional().describe('Only these event names.'),
          content: z.boolean().optional().describe('Accepted for compatibility; events always include their content.'),
        },
        annotations: readOnly,
      },
      ({ limit, markRead, types }) =>
        run('list_unread_activity', async () => {
          try {
            await context.onPoll?.();
          } catch (error) {
            console.error('hkaimcp: onPoll failed', error);
          }
          return notifier.unread(owner, { limit, markRead, types, reader: subscriber, filter: context.unreadFilter });
        }),
    );
    server.registerTool(
      'list_notification_webhook_failures',
      {
        description: 'Notifications that could not be delivered (a 4xx answer such as 400/404/410, or too many tries).',
        inputSchema: { provider: provider.optional(), target_id: targetId, limit: z.number().int().min(1).max(100).optional() },
        annotations: readOnly,
      },
      (input) =>
        run('list_notification_webhook_failures', () =>
          notifier.failures(owner, { provider: input.provider, targetId: input.target_id, limit: input.limit }),
        ),
    );
  }

  if (context.write ?? true) {
    server.registerTool(
      'set_unread_activity_events',
      {
        description:
          'Choose which events list_unread_activity gives this connection from now on (saved on the service). Empty or null: all events. Event names come from get_notification_webhook.',
        inputSchema: { events: z.array(z.string().max(100)).max(50).nullable() },
        annotations: write,
      },
      ({ events }) =>
        run('set_unread_activity_events', async () => ({ events: (await notifier.configureReader(owner, subscriber, { events })).events })),
    );
    server.registerTool(
      'prepare_grok_webhook',
      {
        description:
          'Grok Bot: register a routine POST URL. Returns senderSecret for the routine’s set_sender_secret (keep it out of chat) and, for a new routine or key, a replacementId to pass to test_notification_webhook. Until that test passes, notifications keep going to the previous routine. rotateSecret issues a new key for the same URL.',
        inputSchema: {
          url: z.string().max(2000).describe('The routine’s POST URL.'),
          rotateSecret: z.boolean().optional(),
          label: z.string().max(100).optional(),
        },
        annotations: write,
      },
      (input) => run('prepare_grok_webhook', () => notifier.prepareGrok(owner, input)),
    );
    server.registerTool(
      'set_notification_webhook',
      {
        description:
          'Paseo Hub (provider paseo), another Bearer-key trigger (provider bearer) or a Discord channel webhook (provider discord): save the URL and key. Then call test_notification_webhook.',
        inputSchema: {
          provider: z.enum(['paseo', 'bearer', 'discord']),
          url: z.string().max(2000),
          secret: z.string().max(512).optional().describe('The trigger’s Bearer key. Not needed for Discord.'),
          label: z.string().max(100).optional(),
          events: z.array(z.string().max(100)).max(50).optional().describe('Event names to send; all when omitted.'),
        },
        annotations: write,
      },
      (input) => run('set_notification_webhook', () => notifier.setWebhook(owner, input)),
    );
    server.registerTool(
      'test_notification_webhook',
      {
        description:
          'Send a test notification (by provider or target_id). A 2xx answer turns the target on. Pass replacementId to switch to a prepared Grok routine.',
        inputSchema: { provider: provider.optional(), target_id: targetId, replacementId: z.string().max(100).optional() },
        annotations: external,
      },
      (input) =>
        run('test_notification_webhook', () =>
          notifier.test(owner, { provider: input.provider, targetId: input.target_id, replacementId: input.replacementId }),
        ),
    );
    server.registerTool(
      'retry_notification_webhook_delivery',
      {
        description: 'Send one failed notification again. failureId comes from list_notification_webhook_failures.',
        inputSchema: { failureId: z.string().max(100), provider: provider.optional(), target_id: targetId },
        annotations: external,
      },
      ({ failureId }) => run('retry_notification_webhook_delivery', () => notifier.retry(owner, failureId)),
    );
    server.registerTool(
      'remove_notification_webhook',
      {
        description: 'Stop sending notifications to a provider or target, and drop its queued deliveries.',
        inputSchema: { provider: provider.optional(), target_id: targetId },
        annotations: { ...write, destructiveHint: true },
      },
      (input) => run('remove_notification_webhook', () => notifier.remove(owner, { provider: input.provider, targetId: input.target_id })),
    );
  }

  // MCP events extension. Not in the core protocol, so the SDK has no helper for it. ChatGPT (OpenAI dots) looks for
  // `capabilities.events`; the final extension (SEP-3415) is declared under `capabilities.extensions`.
  if (context.read ?? true) {
    server.server.registerCapabilities({
      events: {},
      extensions: { [EVENTS_EXTENSION]: {} },
    } as Parameters<typeof server.server.registerCapabilities>[0]);
    const method = (name: string, handler: (params: unknown) => unknown) =>
      server.server.setRequestHandler(z.object({ method: z.literal(name), params: z.unknown().optional() }), async ({ params }) => {
        try {
          const result = (await handler(params)) as Record<string, unknown>;
          return usesFinalEvents(params) ? { resultType: 'complete', ...result } : result;
        } catch (error) {
          const final = usesFinalEvents(params);
          if (error instanceof HkaimcpError && (error.code === 'challenge_failed' || error.code === 'timeout')) {
            throw new McpError(final ? EVENTS_ERROR.callbackEndpoint : VERIFICATION_FAILED, 'Webhook verification failed', {
              reason: error.code === 'timeout' ? 'timeout' : 'challenge_failed',
            });
          }
          const message = describeError(error);
          if (final && message === 'invalid_url: Unknown event name')
            throw new McpError(EVENTS_ERROR.notFound, 'Unknown event name', { kind: 'event' });
          if (message) throw new McpError(ErrorCode.InvalidParams, message);
          throw error;
        }
      });
    method('events/list', () => notifier.events());
    method('events/subscribe', (params) => notifier.subscribe(owner, subscriber, params));
    method('events/unsubscribe', (params) => notifier.unsubscribe(owner, subscriber, params));
  }
}

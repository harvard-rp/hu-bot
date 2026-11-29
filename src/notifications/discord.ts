import {
  CannotSendMessagesToThisUserErrorCodes,
  RESTJSONErrorCodes,
  Routes,
  type RESTPostAPIChannelMessageJSONBody,
} from 'discord-api-types/v10';
import type { Completion } from './store.js';

export type DeliveryResult =
  | (Completion & { pauseSeconds?: number; global?: boolean })
  | { outcome: 'blocked'; pauseSeconds?: number };

export type NotificationTransport = (
  discordId: string,
  eventId: string,
  signal: AbortSignal,
) => Promise<DeliveryResult>;

const api = 'https://discord.com/api/v10';
const snowflake = /^[1-9]\d{16,19}$/;
const permanentRecipientCodes = new Set<number>([
  RESTJSONErrorCodes.UnknownUser,
  RESTJSONErrorCodes.InvalidRecipients,
  ...CannotSendMessagesToThisUserErrorCodes,
]);
const rateLimitFallbackSeconds = 60;

function seconds(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim()))
    return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.ceil(number) : undefined;
}

async function readResponse(
  response: Response,
): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    if (value !== null && typeof value === 'object')
      return value as Record<string, unknown>;
  } catch {
    // A 429 can have a non-JSON body. The rate limit headers are still useful.
  }
  return {};
}

type DiscordResponse =
  { id: string; pauseSeconds: number } | { result: DeliveryResult };

async function parseResponse(
  response: Response,
  signal: AbortSignal,
): Promise<DiscordResponse> {
  const body = await readResponse(response);
  const resetAfter = seconds(response.headers.get('x-ratelimit-reset-after'));
  const pauseSeconds =
    response.headers.get('x-ratelimit-remaining') === '0'
      ? (resetAfter ?? 0)
      : 0;
  if (response.status === 429) {
    const delays = [
      seconds(body.retry_after),
      seconds(response.headers.get('retry-after')),
      resetAfter,
    ].filter((value) => value !== undefined);
    const retryAfterSeconds = delays.length
      ? Math.max(1, ...delays)
      : rateLimitFallbackSeconds;
    return {
      result: {
        outcome: 'rate_limited',
        retryAfterSeconds,
        global:
          body.global === true ||
          response.headers.get('x-ratelimit-global') === 'true' ||
          response.headers.get('x-ratelimit-scope') === 'global',
      },
    };
  }

  signal.throwIfAborted();
  if (response.ok && typeof body.id === 'string' && snowflake.test(body.id)) {
    return { id: body.id, pauseSeconds };
  }
  if (
    response.status >= 400 &&
    response.status < 500 &&
    typeof body.code === 'number' &&
    permanentRecipientCodes.has(body.code)
  )
    return { result: { outcome: 'permanent', pauseSeconds } };
  if (response.ok || response.status >= 500 || response.status === 408) {
    return { result: { outcome: 'retry', pauseSeconds } };
  }
  // Invalid credentials, unexpected 4xx and redirects require operator attention.
  return { result: { outcome: 'blocked', pauseSeconds } };
}

export function createNotificationTransport(
  token: string,
  campusUrl: string,
  request: typeof fetch = fetch,
): NotificationTransport {
  async function post(route: string, body: object, signal: AbortSignal) {
    return parseResponse(
      await request(api + route, {
        method: 'POST',
        headers: {
          authorization: `Bot ${token}`,
          'content-type': 'application/json',
          'user-agent':
            'DiscordBot (https://github.com/harvard-rp/hu-bot, 0.1.0)',
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal,
      }),
      signal,
    );
  }

  const content = [
    '**Harvard University — Digital Campus**',
    '',
    'Une nouvelle notification vous attend dans votre espace personnel.',
    '',
    `Consulter le Digital Campus : <${campusUrl}>`,
  ].join('\n');

  return async (discordId, eventId, signal) => {
    let pauseSeconds = 0;
    try {
      const dm = await post(
        Routes.userChannels(),
        { recipient_id: discordId },
        signal,
      );
      if ('result' in dm) return dm.result;

      pauseSeconds = dm.pauseSeconds;
      const payload: RESTPostAPIChannelMessageJSONBody = {
        content,
        allowed_mentions: {
          parse: [],
          users: [],
          roles: [],
          replied_user: false,
        },
        nonce: Buffer.from(eventId.replaceAll('-', ''), 'hex').toString(
          'base64url',
        ),
        enforce_nonce: true,
      };
      // Both calls share one deadline, including reading their response bodies.
      signal.throwIfAborted();
      const message = await post(
        Routes.channelMessages(dm.id),
        payload,
        signal,
      );
      if ('result' in message) {
        return {
          ...message.result,
          pauseSeconds: Math.max(
            pauseSeconds,
            message.result.pauseSeconds ?? 0,
          ),
        };
      }
      return {
        outcome: 'sent',
        pauseSeconds: Math.max(pauseSeconds, message.pauseSeconds),
      };
    } catch {
      return { outcome: 'retry', pauseSeconds };
    }
  };
}

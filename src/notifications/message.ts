import {
  ButtonStyle,
  ComponentType,
  type RESTPostAPIChannelMessageJSONBody,
} from 'discord-api-types/v10';

const copy = {
  character_submitted: [
    'Fiche soumise',
    'Votre fiche a été transmise pour examen.',
  ],
  character_changes_requested: [
    'Correction demandée',
    'Le staff a demandé des corrections. Consultez votre fiche pour connaître les prochaines étapes.',
  ],
  character_approved: [
    'Fiche validée',
    'Le staff a validé votre fiche. Vous pouvez consulter le résultat sur le Digital Campus.',
  ],
  character_rejected: [
    'Fiche refusée',
    'Le staff a refusé votre fiche. Consultez le résultat et les actions disponibles sur le Digital Campus.',
  ],
  character_archived: [
    'Fiche archivée',
    'Votre fiche a été archivée. Retrouvez-la dans votre espace personnel.',
  ],
  character_reopening_requested: [
    'Réouverture demandée',
    'Votre demande de réouverture a été transmise au staff.',
  ],
  character_reopening_accepted: [
    'Réouverture acceptée',
    'Le staff a accepté votre demande. Votre fiche est à nouveau modifiable.',
  ],
  character_reopening_declined: [
    'Réouverture refusée',
    'Le staff a refusé votre demande. Votre fiche reste archivée.',
  ],
} as const;

export interface NotificationMessage {
  kind: keyof typeof copy;
  audience: 'player' | 'staff_review' | 'staff_reopen';
  characterId: string;
  createdAt: Date;
}

export function renderNotification(
  campusUrl: string,
  deliveryId: string,
  event: NotificationMessage,
): RESTPostAPIChannelMessageJSONBody {
  const staff =
    event.audience === 'staff_review'
      ? {
          kind: 'character_submitted',
          title: 'Fiche à examiner',
          description: 'Une fiche a été soumise et attend un examen.',
          path: '/account/staff/characters/',
          label: 'Examiner la fiche',
        }
      : event.audience === 'staff_reopen'
        ? {
            kind: 'character_reopening_requested',
            title: 'Réouverture à examiner',
            description: 'Une demande de réouverture attend une décision.',
            path: '/account/reopening/',
            label: 'Examiner la demande',
          }
        : null;
  const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
  if (
    !Object.hasOwn(copy, event.kind) ||
    !['player', 'staff_review', 'staff_reopen'].includes(event.audience) ||
    (staff && staff.kind !== event.kind) ||
    !uuid.test(event.characterId) ||
    !uuid.test(deliveryId)
  )
    throw new Error('Invalid notification metadata');
  const [title, description] = copy[event.kind];
  return {
    embeds: [
      {
        author: { name: 'Harvard University · Digital Campus' },
        title: staff?.title ?? title,
        description: staff?.description ?? description,
        color: 0xa51c30,
        timestamp: event.createdAt.toISOString(),
      },
    ],
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.Button,
            style: ButtonStyle.Link,
            label: staff?.label ?? 'Consulter la fiche',
            url: new URL(
              (staff?.path ?? '/account/characters/') + event.characterId,
              campusUrl,
            ).href,
          },
        ],
      },
    ],
    allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
    nonce: Buffer.from(deliveryId.replaceAll('-', ''), 'hex').toString(
      'base64url',
    ),
    enforce_nonce: true,
  };
}

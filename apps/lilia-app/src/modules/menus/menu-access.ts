import { ForbiddenException } from '@nestjs/common';

import { PrismaService } from '../../prisma/prisma.service';

/**
 * Qui peut modifier un menu existant (audit admin du 29/11/2026, ADM-13).
 *
 * La création passait déjà par `RestaurantAccessService.resolveTargetRestaurant`
 * (propriétaire, ou ADMIN tracé), mais modifier, supprimer et activer
 * n'acceptaient que le propriétaire : un ADMIN pouvait créer le menu d'une
 * boutique qu'il amorçait, puis ne plus jamais le corriger. Le stock, lui,
 * acceptait l'ADMIN — trois règles pour une seule question.
 *
 * Renvoie l'identifiant de l'ADMIN quand il agit pour un vendeur (à tracer en
 * `VENDOR_CATALOG_EDITED`, comme la création), `null` pour le propriétaire.
 * Le rôle de l'APPELANT est relu en base, jamais celui du propriétaire
 * (correctif B1, `RestaurantAccessService.verifyOwnership`).
 */
export async function assertMenuWriteAccess(
  prisma: PrismaService,
  menu: { restaurant: { owner: { firebaseUid: string } } },
  firebaseUid: string,
  message: string,
): Promise<{ onBehalfOf: string | null }> {
  if (menu.restaurant.owner.firebaseUid === firebaseUid) {
    return { onBehalfOf: null };
  }
  const caller = await prisma.user.findUnique({
    where: { firebaseUid },
    select: { id: true, role: true },
  });
  if (caller?.role === 'ADMIN') return { onBehalfOf: caller.id };
  throw new ForbiddenException(message);
}

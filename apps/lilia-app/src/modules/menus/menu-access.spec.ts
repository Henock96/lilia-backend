import { ForbiddenException } from '@nestjs/common';

import { assertMenuWriteAccess } from './menu-access';

/**
 * ADM-13 (audit admin du 29/11/2026) — modifier, supprimer, activer et
 * réapprovisionner un menu suivent la même règle que sa création :
 * propriétaire, ou ADMIN tracé. Le rôle lu est celui de l'APPELANT.
 */
describe('assertMenuWriteAccess', () => {
  const menu = { restaurant: { owner: { firebaseUid: 'owner-uid' } } };
  const prismaWith = (caller: { id: string; role: string } | null) =>
    ({ user: { findUnique: jest.fn().mockResolvedValue(caller) } }) as never;

  it('le propriétaire passe, sans trace', async () => {
    const prisma = prismaWith(null);
    await expect(
      assertMenuWriteAccess(prisma, menu, 'owner-uid', 'non'),
    ).resolves.toEqual({ onBehalfOf: null });
  });

  it("l'ADMIN passe, et son identifiant est rendu pour la trace", async () => {
    const prisma = prismaWith({ id: 'admin-1', role: 'ADMIN' });
    await expect(
      assertMenuWriteAccess(prisma, menu, 'admin-uid', 'non'),
    ).resolves.toEqual({ onBehalfOf: 'admin-1' });
  });

  it("un autre vendeur est refusé avec le message de l'appelant", async () => {
    const prisma = prismaWith({ id: 'v2', role: 'RESTAURATEUR' });
    await expect(
      assertMenuWriteAccess(prisma, menu, 'autre-uid', 'Pas votre menu'),
    ).rejects.toThrow(new ForbiddenException('Pas votre menu'));
  });

  it('un compte inconnu est refusé', async () => {
    const prisma = prismaWith(null);
    await expect(
      assertMenuWriteAccess(prisma, menu, 'inconnu', 'non'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

import { UserSessionService } from './user-session.service';

/** ADM-08 — la déconnexion d'un ADMIN révoque ses jetons, et celle-là seule. */
describe('UserSessionService', () => {
  const revokeUserTokens = jest.fn();
  const service = new UserSessionService({ revokeUserTokens } as never);

  beforeEach(() => revokeUserTokens.mockReset().mockResolvedValue(undefined));

  it('ADMIN : jetons de rafraîchissement révoqués', async () => {
    await expect(
      service.revokeOnLogout({ id: 'a1', role: 'ADMIN', firebaseUid: 'fb-a1' }),
    ).resolves.toEqual({ revoked: true });
    expect(revokeUserTokens).toHaveBeenCalledWith('fb-a1');
  });

  it.each(['RESTAURATEUR', 'CLIENT', 'LIVREUR'] as const)(
    '%s : rien n’est révoqué (ses autres appareils restent connectés)',
    async (role) => {
      await expect(
        service.revokeOnLogout({ id: 'u1', role, firebaseUid: 'fb-u1' }),
      ).resolves.toEqual({ revoked: false });
      expect(revokeUserTokens).not.toHaveBeenCalled();
    },
  );

  it('échec Firebase : remonté à l’appelant, pas avalé', async () => {
    revokeUserTokens.mockRejectedValue(new Error('firebase down'));
    await expect(
      service.revokeOnLogout({ id: 'a1', role: 'ADMIN', firebaseUid: 'fb-a1' }),
    ).rejects.toThrow('firebase down');
  });
});

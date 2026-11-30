import {
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminCapability } from '@prisma/client';

import { REQUIRE_SECOND_FACTOR_KEY } from '../decorators/require-second-factor.decorator';
import { AdminSecurityGuard } from './admin-security.guard';

/**
 * F3-08 — la garde des gestes financiers : capacité, puis (interrupteur
 * `ADMIN_MFA_REQUIRED`) second facteur et authentification récente.
 */
describe('AdminSecurityGuard', () => {
  const verifyIdToken = jest.fn();
  const firebase = { getAuth: () => ({ verifyIdToken }) };

  function build(opts: {
    capability?: AdminCapability;
    mfa?: boolean;
    role?: string;
    capabilities?: AdminCapability[];
    token?: Record<string, unknown>;
    secondFactor?: boolean;
    secondFactorEnforced?: boolean;
  }) {
    const reflector = {
      getAllAndOverride: (key: string) =>
        key === REQUIRE_SECOND_FACTOR_KEY ? opts.secondFactor : opts.capability,
    } as unknown as Reflector;
    const config = {
      get: (name: string) => {
        if (name === 'ADMIN_MFA_REQUIRED') return opts.mfa ? 'true' : undefined;
        if (name === 'ADMIN_SECOND_FACTOR_ENFORCED') {
          return opts.secondFactorEnforced ? 'true' : undefined;
        }
        return undefined;
      },
    };
    const guard = new AdminSecurityGuard(
      reflector,
      firebase as never,
      config as never,
    );
    const request = {
      user: {
        id: 'a1',
        role: opts.role ?? 'ADMIN',
        adminCapabilities: opts.capabilities ?? [],
      },
      firebaseUser: opts.token ?? {},
      headers: { authorization: 'Bearer tok' },
    };
    const context = {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => request }),
    };
    return () => guard.canActivate(context as never);
  }

  const now = () => Math.floor(Date.now() / 1000);

  beforeEach(() => verifyIdToken.mockReset().mockResolvedValue({}));

  it('route sans capacité : laissée à RolesGuard', async () => {
    await expect(build({})()).resolves.toBe(true);
  });

  it('non-admin (route partagée avec le vendeur) : pas de capacité exigée', async () => {
    await expect(
      build({ capability: 'FINANCE_EXECUTE', role: 'RESTAURATEUR' })(),
    ).resolves.toBe(true);
  });

  it('admin sans la capacité : 403 CAPABILITY_REQUIRED', async () => {
    await expect(
      build({ capability: 'FINANCE_EXECUTE', capabilities: ['SUPPORT'] })(),
    ).rejects.toMatchObject({
      response: { code: 'CAPABILITY_REQUIRED' },
    });
  });

  it('admin avec la capacité, MFA éteinte : autorisé, jeton revérifié (ADM-08)', async () => {
    await expect(
      build({
        capability: 'FINANCE_EXECUTE',
        capabilities: ['FINANCE_EXECUTE'],
      })(),
    ).resolves.toBe(true);
    expect(verifyIdToken).toHaveBeenCalledWith('tok', true);
  });

  /**
   * ADM-08 (audit admin du 29/11/2026) — la révocation (déconnexion, ban)
   * ne valait que pour les gestes FINANCE_* avec MFA : un jeton intercepté
   * ouvrait le reste de `/admin/*` jusqu'à son expiration.
   */
  describe('révocation (ADM-08)', () => {
    const support = {
      capability: 'SUPPORT' as const,
      capabilities: ['SUPPORT' as const],
    };

    it('toute route à capacité : checkRevoked, même MFA éteinte', async () => {
      await expect(build(support)()).resolves.toBe(true);
      expect(verifyIdToken).toHaveBeenCalledWith('tok', true);
    });

    it.each([
      'auth/id-token-revoked',
      'auth/id-token-expired',
      'auth/user-disabled',
    ])('%s : 401 TOKEN_REVOKED', async (code) => {
      verifyIdToken.mockRejectedValue(Object.assign(new Error(code), { code }));
      await expect(build(support)()).rejects.toMatchObject({
        constructor: UnauthorizedException,
        message: 'TOKEN_REVOKED',
      });
    });

    it('Firebase injoignable : 503, la session n’est pas déclarée révoquée', async () => {
      verifyIdToken.mockRejectedValue(
        Object.assign(new Error('timeout'), { code: 'app/network-timeout' }),
      );
      await expect(build(support)()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      await expect(build(support)()).rejects.toMatchObject({
        response: { code: 'SESSION_CHECK_UNAVAILABLE' },
      });
    });

    it('capacité refusée : 403 avant tout appel Firebase', async () => {
      await expect(
        build({ capability: 'FINANCE_EXECUTE', capabilities: ['SUPPORT'] })(),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(verifyIdToken).not.toHaveBeenCalled();
    });

    it('RESTAURATEUR sur une route partagée : pas d’appel Firebase', async () => {
      await expect(
        build({ capability: 'SUPPORT', role: 'RESTAURATEUR' })(),
      ).resolves.toBe(true);
      expect(verifyIdToken).not.toHaveBeenCalled();
    });
  });

  describe('MFA allumée', () => {
    const cap = {
      capability: 'FINANCE_EXECUTE' as const,
      capabilities: ['FINANCE_EXECUTE' as const],
      mfa: true,
    };

    it('sans second facteur : 403 MFA_REQUIRED', async () => {
      await expect(
        build({ ...cap, token: { auth_time: now() } })(),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('geste financier, authentification de plus de 15 min : 401 MFA_STEP_UP_REQUIRED', async () => {
      await expect(
        build({
          ...cap,
          token: {
            firebase: { sign_in_second_factor: 'totp' },
            auth_time: now() - 20 * 60,
          },
        })(),
      ).rejects.toMatchObject({ response: { code: 'MFA_STEP_UP_REQUIRED' } });
    });

    it('geste financier récent : jeton revérifié avec checkRevoked', async () => {
      await expect(
        build({
          ...cap,
          token: {
            firebase: { sign_in_second_factor: 'totp' },
            auth_time: now(),
          },
        })(),
      ).resolves.toBe(true);
      expect(verifyIdToken).toHaveBeenCalledWith('tok', true);
    });

    it('jeton révoqué : 401', async () => {
      verifyIdToken.mockRejectedValue(
        Object.assign(new Error('revoked'), { code: 'auth/id-token-revoked' }),
      );
      await expect(
        build({
          ...cap,
          token: {
            firebase: { sign_in_second_factor: 'totp' },
            auth_time: now(),
          },
        })(),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('SETTINGS : second facteur exigé, mais pas de step-up à 15 min', async () => {
      await expect(
        build({
          capability: 'SETTINGS',
          capabilities: ['SETTINGS'],
          mfa: true,
          token: {
            firebase: { sign_in_second_factor: 'totp' },
            auth_time: now() - 3600,
          },
        })(),
      ).resolves.toBe(true);
    });
  });

  // Lot 1C (ADM-05) — gestes sensibles sans capacité.
  describe('@RequireSecondFactor', () => {
    const sensitive = { secondFactor: true, secondFactorEnforced: true };

    it('ADMIN sans second facteur : 401 MFA_SESSION_REQUIRED', async () => {
      const run = build({ ...sensitive, token: { auth_time: now() } });
      await expect(run()).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(run()).rejects.toMatchObject({
        response: { code: 'MFA_SESSION_REQUIRED' },
      });
    });

    it('ADMIN connecté avec son code : autorisé, sans fenêtre de 15 min ni appel Firebase', async () => {
      await expect(
        build({
          ...sensitive,
          token: {
            firebase: { sign_in_second_factor: 'totp' },
            auth_time: now() - 3 * 3600,
          },
        })(),
      ).resolves.toBe(true);
      expect(verifyIdToken).not.toHaveBeenCalled();
    });

    it('RESTAURATEUR sur une route partagée : jamais concerné', async () => {
      await expect(
        build({ ...sensitive, role: 'RESTAURATEUR', token: {} })(),
      ).resolves.toBe(true);
    });

    it('interrupteur éteint : inchangé', async () => {
      await expect(
        build({ secondFactor: true, secondFactorEnforced: false, token: {} })(),
      ).resolves.toBe(true);
    });

    it('route non marquée : inchangé, même interrupteur allumé', async () => {
      await expect(
        build({ secondFactorEnforced: true, token: {} })(),
      ).resolves.toBe(true);
    });

    it('ADMIN_MFA_REQUIRED seul ne l’active pas (interrupteur dédié)', async () => {
      await expect(
        build({ secondFactor: true, mfa: true, token: {} })(),
      ).resolves.toBe(true);
    });
  });

  /**
   * ADM-05 (audit admin du 29/11/2026) — deux interrupteurs éteints en
   * production laissaient un mot de passe ADMIN suffire, sans que rien ne le
   * dise.
   */
  describe('signalement au démarrage (ADM-05)', () => {
    function guardWith(env: Record<string, string | boolean | undefined>) {
      const guard = new AdminSecurityGuard(
        {} as Reflector,
        firebase as never,
        { get: (k: string) => env[k] } as never,
      );
      const error = jest
        .spyOn(
          (guard as unknown as { logger: { error: (msg: string) => void } })
            .logger,
          'error',
        )
        .mockImplementation(() => undefined);
      return { guard, error };
    }

    it('nomme chaque interrupteur éteint en production', () => {
      const { guard, error } = guardWith({
        NODE_ENV: 'production',
        ADMIN_MFA_REQUIRED: true,
        ADMIN_SECOND_FACTOR_ENFORCED: false,
      });
      guard.onModuleInit();
      expect(error).toHaveBeenCalledTimes(1);
      const message = error.mock.calls[0][0];
      expect(message).toContain('ADMIN_SECOND_FACTOR_ENFORCED');
      expect(message).not.toContain('ADMIN_MFA_REQUIRED');
    });

    it('se tait quand les deux sont allumés', () => {
      const { guard, error } = guardWith({
        NODE_ENV: 'production',
        ADMIN_MFA_REQUIRED: 'true',
        ADMIN_SECOND_FACTOR_ENFORCED: true,
      });
      guard.onModuleInit();
      expect(error).not.toHaveBeenCalled();
    });

    it('se tait hors production', () => {
      const { guard, error } = guardWith({ NODE_ENV: 'development' });
      guard.onModuleInit();
      expect(error).not.toHaveBeenCalled();
    });
  });
});

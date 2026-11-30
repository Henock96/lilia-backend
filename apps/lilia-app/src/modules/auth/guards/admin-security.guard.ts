import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AdminCapability, User } from '@prisma/client';

import { FirebaseService } from '../../firebase/firebase.service';
import { REQUIRE_CAPABILITY_KEY } from '../decorators/require-capability.decorator';
import { REQUIRE_SECOND_FACTOR_KEY } from '../decorators/require-second-factor.decorator';
import { AuthenticatedRequest } from '../types/authenticated-request.interface';

/** Interrupteurs qui protègent un compte ADMIN volé (ADM-05). */
export const ADMIN_PROTECTION_SWITCHES = [
  'ADMIN_MFA_REQUIRED',
  'ADMIN_SECOND_FACTOR_ENFORCED',
] as const;

/** Âge maximal de la dernière authentification pour un geste FINANCE_* (R-08.2). */
export const FINANCE_STEP_UP_MINUTES = 15;

/**
 * Codes Firebase qui disent « ce jeton ne vaut plus » (ADM-08). Le jeton a pu
 * expirer entre `FirebaseAuthGuard` et ici, ou le compte être désactivé (ban).
 */
const REVOKED_TOKEN_CODES: readonly string[] = [
  'auth/id-token-revoked',
  'auth/id-token-expired',
  'auth/user-disabled',
  'auth/user-not-found',
  'auth/argument-error',
];

const MFA_CAPABILITIES: readonly AdminCapability[] = [
  AdminCapability.FINANCE_EXECUTE,
  AdminCapability.FINANCE_APPROVE,
  AdminCapability.USER_ROLES,
  AdminCapability.SETTINGS,
];

/**
 * F3-08 — qu'un compte ADMIN volé ne suffise pas à sortir de l'argent.
 *
 * Après `RolesGuard` (qui a chargé `request.user`), sur les seules routes
 * marquées `@RequireCapability` :
 *
 *  1. **capacité** : l'administrateur doit la porter (403 `CAPABILITY_REQUIRED`) ;
 *  2. **MFA** — seulement si `ADMIN_MFA_REQUIRED=true`, à allumer une fois
 *     TOTP activé dans Firebase et les admins enrôlés :
 *     - second facteur présent dans le jeton (403 `MFA_REQUIRED`) ;
 *     - pour `FINANCE_*`, authentification de moins de 15 min
 *       (401 `MFA_STEP_UP_REQUIRED`) ;
 *  3. **révocation** (ADM-08, audit admin du 29/11/2026) : jeton revérifié
 *     avec `checkRevoked` sur **toute** route à capacité — c'est-à-dire tout
 *     `/admin/*` classé. La déconnexion d'un ADMIN révoque ses jetons
 *     (`POST /users/me/logout`) ; sans cette vérification, un jeton
 *     intercepté restait utilisable jusqu'à 1 h. Un appel Firebase par
 *     requête ADMIN, sur un trafic de quelques opérateurs.
 */
@Injectable()
export class AdminSecurityGuard implements CanActivate, OnModuleInit {
  private readonly logger = new Logger(AdminSecurityGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly firebase: FirebaseService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const capability = this.reflector.getAllAndOverride<AdminCapability>(
      REQUIRE_CAPABILITY_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!capability) {
      const secondFactor = this.reflector.getAllAndOverride<boolean>(
        REQUIRE_SECOND_FACTOR_KEY,
        [context.getHandler(), context.getClass()],
      );
      return secondFactor ? this.checkSecondFactor(context) : true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = request.user as User | undefined;
    if (user?.role !== 'ADMIN') return true; // RolesGuard a déjà tranché

    if (!(user.adminCapabilities ?? []).includes(capability)) {
      this.logger.warn(
        `Capacité ${capability} refusée à l'administrateur ${user.id}`,
      );
      throw new ForbiddenException({
        message:
          'Votre compte administrateur n’a pas la capacité requise pour ce geste.',
        code: 'CAPABILITY_REQUIRED',
        capability,
      });
    }

    if (this.mfaRequired() && MFA_CAPABILITIES.includes(capability)) {
      this.checkMfa(request, capability);
    }
    await this.assertNotRevoked(request);
    return true;
  }

  private checkMfa(
    request: AuthenticatedRequest,
    capability: AdminCapability,
  ): void {
    const token = request.firebaseUser as
      | { firebase?: { sign_in_second_factor?: string }; auth_time?: number }
      | undefined;
    if (!token?.firebase?.sign_in_second_factor) {
      throw new ForbiddenException({
        message:
          'Ce geste exige la double authentification. Activez-la sur votre compte administrateur.',
        code: 'MFA_REQUIRED',
      });
    }
    if (capability.startsWith('FINANCE_')) {
      const ageMinutes = (Date.now() / 1000 - (token.auth_time ?? 0)) / 60;
      if (ageMinutes > FINANCE_STEP_UP_MINUTES) {
        throw new UnauthorizedException({
          message: 'Confirmez votre identité avec votre code pour ce geste.',
          code: 'MFA_STEP_UP_REQUIRED',
        });
      }
    }
  }

  /**
   * ADM-08 — un jeton émis avant la révocation (déconnexion, ban) est refusé.
   *
   * Fermé par défaut, mais sans confondre les causes : une révocation est un
   * 401 `TOKEN_REVOKED` (« reconnectez-vous ») ; un Firebase injoignable est
   * un 503 — le traiter en 401 déconnecterait tous les opérateurs au premier
   * incident réseau, alors que leur session est intacte.
   */
  private async assertNotRevoked(request: AuthenticatedRequest): Promise<void> {
    const raw = request.headers.authorization?.split(' ')[1];
    try {
      await this.firebase.getAuth().verifyIdToken(raw ?? '', true);
    } catch (err) {
      const code = (err as { code?: string }).code ?? '';
      if (REVOKED_TOKEN_CODES.includes(code)) {
        throw new UnauthorizedException('TOKEN_REVOKED');
      }
      this.logger.warn(
        `Vérification de révocation impossible : ${code || 'erreur inconnue'}`,
      );
      throw new ServiceUnavailableException({
        message:
          'Vérification de la session indisponible. Réessayez dans un instant.',
        code: 'SESSION_CHECK_UNAVAILABLE',
      });
    }
  }

  /**
   * Lot 1C (ADM-05) — route `@RequireSecondFactor` : l'ADMIN doit s'être
   * connecté avec son second facteur. Interrupteur dédié
   * `ADMIN_SECOND_FACTOR_ENFORCED`, allumé une fois l'admin web et l'app
   * vendeurs à jour (ils savent traiter `MFA_SESSION_REQUIRED`).
   *
   * 401 et non 403 : la réponse est « reconnectez-vous », comme le step-up ;
   * l'admin web y répond par sa fenêtre de réauthentification.
   */
  private checkSecondFactor(context: ExecutionContext): boolean {
    if (!this.flag('ADMIN_SECOND_FACTOR_ENFORCED')) return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const user = request.user as User | undefined;
    if (user?.role !== 'ADMIN') return true;
    const token = request.firebaseUser as
      | { firebase?: { sign_in_second_factor?: string } }
      | undefined;
    if (token?.firebase?.sign_in_second_factor) return true;
    this.logger.warn(
      `Geste sensible refusé sans second facteur : administrateur ${user.id}`,
    );
    throw new UnauthorizedException({
      message:
        'Reconnectez-vous avec votre code de double authentification pour faire ce geste.',
      code: 'MFA_SESSION_REQUIRED',
    });
  }

  /**
   * ADM-05 (audit admin du 29/11/2026) — la protection d'un compte ADMIN volé
   * tient à deux interrupteurs, éteints par défaut, et rien ne disait en
   * production qu'ils l'étaient. Pas d'échec de démarrage : allumer
   * `ADMIN_SECOND_FACTOR_ENFORCED` suppose les apps à jour, et faire tomber
   * l'API pour le rappeler serait pire que le risque. Une erreur journalisée
   * à chaque démarrage, nommant ce qui manque.
   */
  onModuleInit(): void {
    if (this.config?.get<string>('NODE_ENV') !== 'production') return;
    const off = ADMIN_PROTECTION_SWITCHES.filter((name) => !this.flag(name));
    if (off.length > 0) {
      this.logger.error(
        `Protection des comptes ADMIN incomplète en production : ${off.join(', ')} ` +
          '≠ true. Un mot de passe administrateur suffit alors aux gestes concernés.',
      );
    }
  }

  private mfaRequired(): boolean {
    return this.flag('ADMIN_MFA_REQUIRED');
  }

  private flag(name: string): boolean {
    const raw = this.config?.get<string | boolean>(name);
    return raw === true || raw === 'true';
  }
}

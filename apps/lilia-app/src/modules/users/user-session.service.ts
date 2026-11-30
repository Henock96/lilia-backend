import { Injectable, Logger } from '@nestjs/common';
import { User } from '@prisma/client';

import { FirebaseService } from '../firebase/firebase.service';

/**
 * Déconnexion côté serveur (audit admin du 29/11/2026, ADM-08).
 *
 * La déconnexion du back-office ne faisait que `signOut` Firebase dans le
 * navigateur : le jeton déjà émis restait valable jusqu'à son expiration
 * (≤ 1 h), et un jeton intercepté (poste partagé, extension) continuait d'ouvrir
 * les routes `/admin/*`. Pour un ADMIN, la déconnexion révoque désormais ses
 * jetons de rafraîchissement ; `AdminSecurityGuard` refuse ensuite, sur toute
 * route à capacité, un jeton émis avant cette révocation.
 *
 * ADMIN seulement : la révocation vaut pour **toutes** les sessions du compte.
 * Un RESTAURATEUR qui quitte le site serait aussi déconnecté de l'app
 * vendeurs sur son téléphone — et ses routes ne vérifient pas la révocation.
 */
@Injectable()
export class UserSessionService {
  private readonly logger = new Logger(UserSessionService.name);

  constructor(private readonly firebase: FirebaseService) {}

  async revokeOnLogout(user: Pick<User, 'id' | 'role' | 'firebaseUid'>) {
    if (user.role !== 'ADMIN') return { revoked: false };
    await this.firebase.revokeUserTokens(user.firebaseUid);
    this.logger.log(
      `Sessions révoquées à la déconnexion : administrateur ${user.id}`,
    );
    return { revoked: true };
  }
}

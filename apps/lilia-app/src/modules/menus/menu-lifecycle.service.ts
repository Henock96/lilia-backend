/* eslint-disable prettier/prettier */
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { AdminAuditAction } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { assertMenuWriteAccess } from './menu-access';
import {
  CATALOG_CHANGED,
  CatalogChangedEvent,
} from '../events/catalog-events';

/**
 * Cycle de vie des menus (extrait de MenusService — LIL-141).
 *
 * Opérations légères sur un menu existant : suppression (avec nettoyage du
 * produit phantom pour les PLAT_SPECIAL), mise à jour du stock et activation.
 * Séparé de MenuCommandService (authoring) pour rester sous la cible ~400 LOC.
 */
@Injectable()
export class MenuLifecycleService {
  private readonly logger = new Logger(MenuLifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly audit: AdminAuditService,
  ) {}

  /**
   * ADM-13 — un ADMIN qui touche au menu d'un vendeur laisse une trace, comme
   * à la création (`MenuCommandService.create`).
   */
  private async recordAdminEdit(
    adminId: string | null,
    menu: { id: string; nom: string; restaurantId: string },
    action: 'delete' | 'stock' | 'toggle',
  ): Promise<void> {
    if (!adminId) return;
    await this.audit.record({
      actorId: adminId,
      action: AdminAuditAction.VENDOR_CATALOG_EDITED,
      targetType: 'Restaurant',
      targetId: menu.restaurantId,
      metadata: { entity: 'MenuDuJour', menuId: menu.id, nom: menu.nom, action },
    });
  }

  /** Cf. `ProductCommandService.touchCatalog` — émis hors transaction. */
  private touchCatalog(restaurantId: string, reason: string): void {
    this.eventEmitter.emit(
      CATALOG_CHANGED,
      new CatalogChangedEvent(restaurantId, reason),
    );
  }

  /**
   * Supprimer un menu
   * Pour PLAT_SPECIAL, supprime aussi le produit phantom associe
   */
  async remove(id: string, firebaseUid: string) {
    // 1. Vérifier que le menu existe
    const menu = await this.prisma.menuDuJour.findUnique({
      where: { id },
      include: {
        restaurant: {
          include: {
            owner: true,
          },
        },
        products: true,
      },
    });

    if (!menu) {
      throw new NotFoundException('Menu non trouvé');
    }

    // 2. Propriétaire, ou ADMIN tracé (ADM-13)
    const { onBehalfOf } = await assertMenuWriteAccess(
      this.prisma,
      menu,
      firebaseUid,
      'Vous n\'êtes pas autorisé à supprimer ce menu',
    );

    // 3. Si PLAT_SPECIAL, recuperer l'ID du produit phantom avant suppression
    const phantomProductId =
      menu.type === 'PLAT_SPECIAL' && menu.products.length > 0
        ? menu.products[0].productId
        : null;

    // 4. Supprimer le menu (cascade sur MenuProduct)
    //
    // ⚠️ Les lignes de panier du menu partent AVEC lui, dans la même
    // transaction. `CartItem.menuId` est en `ON DELETE SET NULL` : sans cette
    // purge, chaque ligne du menu survivait en produit individuel, facturé au
    // prix de sa variante — le client qui avait mis « Menu midi 3 500 F » au
    // panier payait la somme des plats à la carte, sans que rien ne le lui
    // signale (constat de la Phase 2, suite de F-02).
    await this.prisma.$transaction([
      this.prisma.cartItem.deleteMany({ where: { menuId: id } }),
      this.prisma.menuDuJour.delete({ where: { id } }),
    ]);

    // 5. Supprimer le produit phantom si PLAT_SPECIAL
    if (phantomProductId) {
      try {
        // Supprimer les variantes puis le produit
        await this.prisma.productVariant.deleteMany({
          where: { productId: phantomProductId },
        });
        await this.prisma.product.delete({
          where: { id: phantomProductId },
        });
        this.logger.log(
          `🗑️ Produit phantom ${phantomProductId} supprime avec le menu PLAT_SPECIAL ${id}`,
        );
      } catch {
        // Le produit phantom peut etre reference par des commandes passees,
        // dans ce cas on le laisse (orphelin mais necessaire pour l'historique)
      }
    }

    await this.recordAdminEdit(onBehalfOf, menu, 'delete');
    this.touchCatalog(menu.restaurantId, 'menu.removed');

    return {
      message: 'Menu supprimé avec succès',
    };
  }

  /**
   * Met à jour le stock d'un menu
   */
  async updateStock(menuId: string, stockQuotidien: number | null, firebaseUid: string) {
    const menu = await this.prisma.menuDuJour.findUnique({
      where: { id: menuId },
      include: { restaurant: { include: { owner: true } } },
    });

    if (!menu) {
      throw new NotFoundException('Menu non trouvé');
    }

    const { onBehalfOf } = await assertMenuWriteAccess(
      this.prisma,
      menu,
      firebaseUid,
      'Vous n\'êtes pas autorisé à modifier le stock de ce menu',
    );

    const updated = await this.prisma.menuDuJour.update({
      where: { id: menuId },
      data: {
        stockQuotidien: stockQuotidien,
        stockRestant: stockQuotidien,
      },
    });

    await this.recordAdminEdit(onBehalfOf, menu, 'stock');
    this.touchCatalog(updated.restaurantId, 'menu.stock');

    return {
      message: 'Stock du menu mis à jour avec succès',
      data: updated,
    };
  }

  /**
   * Désactiver/activer un menu
   */
  async toggleActive(id: string, firebaseUid: string) {
    const menu = await this.prisma.menuDuJour.findUnique({
      where: { id },
      include: {
        restaurant: {
          include: {
            owner: true,
          },
        },
      },
    });

    if (!menu) {
      throw new NotFoundException('Menu non trouvé');
    }

    const { onBehalfOf } = await assertMenuWriteAccess(
      this.prisma,
      menu,
      firebaseUid,
      'Vous n\'êtes pas autorisé à modifier ce menu',
    );

    const updatedMenu = await this.prisma.menuDuJour.update({
      where: { id },
      data: {
        isActive: !menu.isActive,
      },
    });

    await this.recordAdminEdit(onBehalfOf, menu, 'toggle');
    this.touchCatalog(updatedMenu.restaurantId, 'menu.toggled');

    return {
      message: `Menu ${updatedMenu.isActive ? 'activé' : 'désactivé'} avec succès`,
      data: updatedMenu,
    };
  }
}

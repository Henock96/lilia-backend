/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PhotosCommonService, MAX_PHOTOS_PER_ENTITY } from './photos-common.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';

/**
 * Tests unitaires PhotosCommonService.
 * Prisma + Cloudinary mockés au minimum nécessaire à chaque cas.
 */
describe('PhotosCommonService', () => {
  let service: PhotosCommonService;
  let prismaMock: any;
  let cloudinaryMock: any;

  beforeEach(() => {
    prismaMock = {
      restaurant: { findUnique: jest.fn(), count: jest.fn() },
      vendorPhoto: { count: jest.fn(), updateMany: jest.fn() },
      productImage: { count: jest.fn(), updateMany: jest.fn() },
      menuImage: { count: jest.fn(), updateMany: jest.fn() },
    };
    cloudinaryMock = {
      deleteImage: jest.fn(),
      uploaderOf: jest.fn(),
      extractPublicId: jest.fn(),
    };
    service = new PhotosCommonService(
      prismaMock as PrismaService,
      cloudinaryMock as CloudinaryService,
    );
  });

  describe('assertRestaurantOwnership', () => {
    it('no-op si user.role === ADMIN', async () => {
      await service.assertRestaurantOwnership('r_1', { id: 'u_admin', role: 'ADMIN' });
      expect(prismaMock.restaurant.findUnique).not.toHaveBeenCalled();
    });

    it('throws NotFound si restaurant inconnu', async () => {
      prismaMock.restaurant.findUnique.mockResolvedValue(null);
      await expect(
        service.assertRestaurantOwnership('r_missing', { id: 'u_1', role: 'RESTAURATEUR' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws Forbidden si owner différent', async () => {
      prismaMock.restaurant.findUnique.mockResolvedValue({ ownerId: 'u_other' });
      await expect(
        service.assertRestaurantOwnership('r_1', { id: 'u_1', role: 'RESTAURATEUR' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('no-op si owner === user.id', async () => {
      prismaMock.restaurant.findUnique.mockResolvedValue({ ownerId: 'u_1' });
      await expect(
        service.assertRestaurantOwnership('r_1', { id: 'u_1', role: 'RESTAURATEUR' }),
      ).resolves.toBeUndefined();
    });
  });

  describe('assertUnderMax', () => {
    it('no-op si count < MAX', async () => {
      prismaMock.vendorPhoto.count.mockResolvedValue(MAX_PHOTOS_PER_ENTITY - 1);
      await expect(
        service.assertUnderMax('vendorPhoto', { restaurantId: 'r_1' }),
      ).resolves.toBeUndefined();
    });

    it('throws BadRequest si count >= MAX', async () => {
      prismaMock.vendorPhoto.count.mockResolvedValue(MAX_PHOTOS_PER_ENTITY);
      await expect(
        service.assertUnderMax('vendorPhoto', { restaurantId: 'r_1' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('demoteOtherCovers', () => {
    it('met isCover=false sur autres photos de l\'entité (avec keepId)', async () => {
      await service.demoteOtherCovers('vendorPhoto', { restaurantId: 'r_1' }, 'photo_keep');
      expect(prismaMock.vendorPhoto.updateMany).toHaveBeenCalledWith({
        where: { restaurantId: 'r_1', NOT: { id: 'photo_keep' }, isCover: true },
        data: { isCover: false },
      });
    });

    it('met isCover=false sur toutes les photos (sans keepId)', async () => {
      await service.demoteOtherCovers('vendorPhoto', { restaurantId: 'r_1' }, null);
      expect(prismaMock.vendorPhoto.updateMany).toHaveBeenCalledWith({
        where: { restaurantId: 'r_1', isCover: true },
        data: { isCover: false },
      });
    });
  });

  /**
   * ADM-01 (audit admin du 29/11/2026) — la destruction se fait avec la clé
   * d'administration de la plateforme. Un vendeur créait une photo sur SA
   * boutique avec le `publicId` d'un concurrent, la supprimait, et l'image du
   * concurrent disparaissait. La destruction exige maintenant que l'image ne
   * soit plus référencée et qu'elle ait été déposée par la boutique ou par
   * l'auteur de la suppression.
   */
  describe('cleanupCloudinary', () => {
    const scope = { restaurantId: 'r_1', actorId: 'u_actor' };
    const ID = 'lilia-food/restaurants/abc123';

    beforeEach(() => {
      prismaMock.vendorPhoto.count.mockResolvedValue(0);
      prismaMock.productImage.count.mockResolvedValue(0);
      prismaMock.menuImage.count.mockResolvedValue(0);
      prismaMock.restaurant.count.mockResolvedValue(0);
      prismaMock.restaurant.findUnique.mockResolvedValue({ ownerId: 'u_owner' });
      cloudinaryMock.deleteImage.mockResolvedValue(undefined);
    });

    it('no-op si publicId est null', async () => {
      await service.cleanupCloudinary(null, scope);
      expect(cloudinaryMock.deleteImage).not.toHaveBeenCalled();
    });

    it('no-op si publicId est undefined', async () => {
      await service.cleanupCloudinary(undefined, scope);
      expect(cloudinaryMock.deleteImage).not.toHaveBeenCalled();
    });

    it('détruit une image déposée par le propriétaire de la boutique', async () => {
      cloudinaryMock.uploaderOf.mockResolvedValue('u_owner');
      await service.cleanupCloudinary(ID, scope);
      expect(cloudinaryMock.deleteImage).toHaveBeenCalledWith(ID);
    });

    it("détruit une image déposée par l'auteur de la suppression (ADMIN)", async () => {
      cloudinaryMock.uploaderOf.mockResolvedValue('u_actor');
      await service.cleanupCloudinary(ID, scope);
      expect(cloudinaryMock.deleteImage).toHaveBeenCalledWith(ID);
    });

    it("ne détruit PAS l'image d'une autre boutique (attaque ADM-01)", async () => {
      cloudinaryMock.uploaderOf.mockResolvedValue('u_concurrent');
      await service.cleanupCloudinary(ID, scope);
      expect(cloudinaryMock.deleteImage).not.toHaveBeenCalled();
    });

    it('ne détruit rien quand le déposant est inconnu (image ancienne)', async () => {
      cloudinaryMock.uploaderOf.mockResolvedValue(null);
      await service.cleanupCloudinary(ID, scope);
      expect(cloudinaryMock.deleteImage).not.toHaveBeenCalled();
    });

    it.each([
      ['une photo de vitrine', 'vendorPhoto'],
      ['une image produit', 'productImage'],
      ['une image de menu', 'menuImage'],
    ])('ne détruit rien si %s la référence encore', async (_l, table) => {
      prismaMock[table].count.mockResolvedValue(1);
      cloudinaryMock.uploaderOf.mockResolvedValue('u_owner');
      await service.cleanupCloudinary(ID, scope);
      expect(cloudinaryMock.deleteImage).not.toHaveBeenCalled();
    });

    it("ne détruit rien si c'est le logo d'une boutique", async () => {
      prismaMock.restaurant.count.mockResolvedValue(1);
      cloudinaryMock.uploaderOf.mockResolvedValue('u_owner');
      await service.cleanupCloudinary(ID, scope);
      expect(cloudinaryMock.deleteImage).not.toHaveBeenCalled();
    });

    it('avale silencieusement les erreurs Cloudinary', async () => {
      cloudinaryMock.uploaderOf.mockResolvedValue('u_owner');
      cloudinaryMock.deleteImage.mockRejectedValue(new Error('Cloudinary down'));
      await expect(service.cleanupCloudinary(ID, scope)).resolves.toBeUndefined();
    });
  });

  describe('resolvePublicId', () => {
    it("délègue à l'extraction stricte du service Cloudinary", () => {
      cloudinaryMock.extractPublicId.mockReturnValue('lilia-food/products/x');
      expect(service.resolvePublicId('https://res.cloudinary.com/c/image/upload/lilia-food/products/x.jpg'))
        .toBe('lilia-food/products/x');
    });
  });
});

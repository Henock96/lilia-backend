import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PhotosCommonService } from '../photos-common/photos-common.service';
import { PUBLIC_VENDOR_WHERE } from '../../common/vendor-visibility';
import {
  CreateMenuImageDto,
  UpdateMenuImageDto,
  ReorderMenuImagesDto,
} from './dto';

@Injectable()
export class MenuImagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly common: PhotosCommonService,
  ) {}

  /** Route PUBLIQUE — même frontière de visibilité que la fiche vendeur. */
  async list(menuDuJourId: string) {
    if (!menuDuJourId) {
      throw new BadRequestException('menuDuJourId requis');
    }
    const visible = await this.prisma.menuDuJour.findFirst({
      where: { id: menuDuJourId, restaurant: PUBLIC_VENDOR_WHERE },
      select: { id: true },
    });
    if (!visible) throw new NotFoundException('Menu introuvable');

    return this.prisma.menuImage.findMany({
      where: { menuDuJourId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * Galerie vue par son vendeur ou un administrateur, sans frontière de
   * visibilité. Même raison que `ProductImagesService.listForOwner` : le
   * back-office lisait la route publique et voyait donc vide tout ce qui
   * n'était pas encore publié — précisément ce qu'il est là pour remplir.
   */
  async listForOwner(menuDuJourId: string, user: { id: string; role: string }) {
    if (!menuDuJourId) {
      throw new BadRequestException('menuDuJourId requis');
    }
    await this.assertMenuOwnership(menuDuJourId, user);
    return this.prisma.menuImage.findMany({
      where: { menuDuJourId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  private async assertMenuOwnership(
    menuDuJourId: string,
    user: { id: string; role: string },
  ): Promise<string> {
    const menu = await this.prisma.menuDuJour.findUnique({
      where: { id: menuDuJourId },
      select: { restaurantId: true },
    });
    if (!menu) throw new NotFoundException('Menu introuvable');
    await this.common.assertRestaurantOwnership(menu.restaurantId, user);
    return menu.restaurantId;
  }

  async create(dto: CreateMenuImageDto, user: { id: string; role: string }) {
    await this.assertMenuOwnership(dto.menuDuJourId, user);
    await this.common.assertUnderMax('menuImage', {
      menuDuJourId: dto.menuDuJourId,
    });

    return this.prisma.$transaction(async (tx) => {
      if (dto.isCover) {
        await this.common.demoteOtherCovers(
          'menuImage',
          { menuDuJourId: dto.menuDuJourId },
          null,
          tx,
        );
      }
      return tx.menuImage.create({
        data: {
          menuDuJourId: dto.menuDuJourId,
          url: dto.url,
          // ADM-01 — déduit de l'URL, jamais repris de la requête.
          publicId: this.common.resolvePublicId(dto.url),
          alt: dto.alt ?? null,
          isCover: dto.isCover ?? false,
        },
      });
    });
  }

  async update(
    id: string,
    dto: UpdateMenuImageDto,
    user: { id: string; role: string },
  ) {
    const image = await this.prisma.menuImage.findUnique({ where: { id } });
    if (!image) throw new NotFoundException('Image introuvable');
    await this.assertMenuOwnership(image.menuDuJourId, user);

    return this.prisma.$transaction(async (tx) => {
      if (dto.isCover === true) {
        await this.common.demoteOtherCovers(
          'menuImage',
          { menuDuJourId: image.menuDuJourId },
          id,
          tx,
        );
      }
      return tx.menuImage.update({
        where: { id },
        data: {
          ...(dto.alt !== undefined && { alt: dto.alt }),
          ...(dto.displayOrder !== undefined && {
            displayOrder: dto.displayOrder,
          }),
          ...(dto.isCover !== undefined && { isCover: dto.isCover }),
        },
      });
    });
  }

  async remove(id: string, user: { id: string; role: string }) {
    const image = await this.prisma.menuImage.findUnique({ where: { id } });
    if (!image) throw new NotFoundException('Image introuvable');
    const restaurantId = await this.assertMenuOwnership(
      image.menuDuJourId,
      user,
    );

    await this.prisma.menuImage.delete({ where: { id } });
    await this.common.promoteNextCover('menuImage', {
      menuDuJourId: image.menuDuJourId,
    });
    await this.common.cleanupCloudinary(image.publicId, {
      restaurantId,
      actorId: user.id,
    });
    return { success: true };
  }

  async reorder(dto: ReorderMenuImagesDto, user: { id: string; role: string }) {
    await this.assertMenuOwnership(dto.menuDuJourId, user);

    const images = await this.prisma.menuImage.findMany({
      where: { id: { in: dto.ids } },
      select: { id: true, menuDuJourId: true },
    });
    if (images.length !== dto.ids.length) {
      throw new BadRequestException('Certaines images sont introuvables');
    }
    const wrongOwner = images.find((p) => p.menuDuJourId !== dto.menuDuJourId);
    if (wrongOwner) {
      throw new BadRequestException(
        "Certaines images n'appartiennent pas au menu cible",
      );
    }

    return this.prisma.$transaction(
      dto.ids.map((id, index) =>
        this.prisma.menuImage.update({
          where: { id },
          data: { displayOrder: index },
        }),
      ),
    );
  }
}

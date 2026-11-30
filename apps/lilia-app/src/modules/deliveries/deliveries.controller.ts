/* eslint-disable prettier/prettier */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { User } from '@prisma/client';
import { DecodedIdToken } from 'firebase-admin/auth';

import { DeliveriesService } from './deliveries.service';
import { DeliveryClaimService } from './delivery-claim.service';
import { DeliveryDispatchService } from './dispatch/delivery-dispatch.service';
import { AbandonDeliveryDto, AssignDeliveryDto, DeclineDeliveryDto, DeliveryStatus, SetDriverStatusDto, UpdateDeliveryStatusDto } from './dto/update-delivery.dto';
import { UpdateLocationDto } from './dto/update-location.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { FirebaseUser } from '../auth/decorators/firebase-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { RequireSecondFactor } from '../auth/decorators/require-second-factor.decorator';
import { PaginationQueryDto } from '../../common/pagination/pagination-query.dto';

@ApiTags('Deliveries')
@ApiBearerAuth()
@Controller('deliveries')
export class DeliveriesController {
  constructor(
    private readonly deliveriesService: DeliveriesService,
    private readonly claims: DeliveryClaimService,
    private readonly dispatch: DeliveryDispatchService,
  ) {}

  /**
   * GET /deliveries/restaurant
   * Récupère toutes les livraisons pour le restaurant du propriétaire connecté
   */
  @Get('restaurant')
  @Roles('RESTAURATEUR', 'ADMIN')
  @ApiOperation({ summary: 'Livraisons du restaurant connecté' })
  @ApiQuery({ name: 'status', required: false, enum: DeliveryStatus })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  findAllForRestaurant(
    @FirebaseUser() fbUser: DecodedIdToken,
    @Query() query: PaginationQueryDto,
    @Query('status') status?: DeliveryStatus,
  ) {
    return this.deliveriesService.findAllForRestaurant(
      fbUser.uid,
      status,
      query.page,
      query.limit,
    );
  }

  /**
   * GET /deliveries/mine
   * Récupère les livraisons assignées au livreur connecté
   */
  @Get('mine')
  @Roles('LIVREUR')
  @ApiOperation({ summary: 'Mes livraisons assignées (livreur)' })
  @ApiQuery({ name: 'status', required: false, enum: DeliveryStatus })
  findMyDeliveries(
    @FirebaseUser() fbUser: DecodedIdToken,
    @Query() pagination: PaginationQueryDto,
    @Query('status') status?: DeliveryStatus,
  ) {
    return this.deliveriesService.findAllForDeliverer(
      fbUser.uid,
      status,
      pagination.page,
      pagination.limit,
    );
  }

  /**
   * GET /deliveries/deliverers
   * Récupère la liste des livreurs disponibles
   */
  @Get('deliverers')
  @Roles('RESTAURATEUR', 'ADMIN')
  @ApiOperation({ summary: 'Livreurs disponibles' })
  getAvailableDeliverers(@CurrentUser() user: User) {
    return this.deliveriesService.getAvailableDeliverers(user);
  }

  @Get('my-missions')
  @Roles('LIVREUR')
  getMyMissions(@FirebaseUser() fbUser: DecodedIdToken) {
    return this.deliveriesService.getMyAssignedDeliveries(fbUser.uid);
  }

  /**
   * GET /deliveries/available — dispatch FCFS (10/11/2026).
   *
   * Les courses ouvertes que CE livreur peut accepter, de la plus ancienne à
   * la plus récente. Projection d'offre : ni client, ni adresse, ni montant.
   */
  @Get('available')
  @Roles('LIVREUR')
  @ApiOperation({ summary: 'Commandes prêtes à prendre (premier arrivé, premier servi)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  listAvailable(
    @FirebaseUser() fbUser: DecodedIdToken,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.claims.listAvailable(fbUser.uid, pagination.page, pagination.limit);
  }

  /**
   * GET /deliveries/by-order/:orderId/dispatch — verdict serveur pour les
   * écrans vendeur et admin : état de la recherche et droit d'assigner.
   */
  @Get('by-order/:orderId/dispatch')
  @Roles('RESTAURATEUR', 'ADMIN')
  @ApiOperation({ summary: 'État de la recherche de livreur d’une commande' })
  @ApiParam({ name: 'orderId' })
  getOrderDispatch(
    @Param('orderId') orderId: string,
    @CurrentUser() user: User,
  ) {
    return this.dispatch.orderDispatchView(orderId, user.id);
  }

  @Patch('driver-status')
  @Roles('LIVREUR')
  @HttpCode(HttpStatus.OK)
  setStatus(
    @FirebaseUser() fbUser: DecodedIdToken,
    @Body() dto: SetDriverStatusDto,
  ) {
    return this.deliveriesService.setDriverStatus(fbUser.uid, dto.status);
  }

  /**
   * GET /deliveries/by-order/:orderId
   * Récupère la livraison et la position du livreur pour une commande (côté client)
   */
  @Get('by-order/:orderId')
  @Roles('CLIENT', 'RESTAURATEUR', 'ADMIN', 'LIVREUR')
  @ApiOperation({ summary: 'Position du livreur pour une commande' })
  @ApiParam({ name: 'orderId' })
  findByOrderId(
    @Param('orderId') orderId: string,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.findByOrderId(orderId, fbUser.uid);
  }

  /**
   * PATCH /deliveries/by-order/:orderId/assign
   * Assigne un livreur à une commande (crée la livraison si elle n'existe pas)
   */
  @Patch('by-order/:orderId/assign')
  @Roles('RESTAURATEUR', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Assigner un livreur via l\'ID commande' })
  @ApiParam({ name: 'orderId' })
  @RequireSecondFactor()
  assignDelivererToOrder(
    @Param('orderId') orderId: string,
    @Body() dto: AssignDeliveryDto,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.assignDelivererToOrder(orderId, dto.delivererId, fbUser.uid);
  }

  /**
   * GET /deliveries/:id
   * Récupère une livraison par son ID
   */
  @Get(':id')
  @Roles('RESTAURATEUR', 'ADMIN', 'LIVREUR')
  @ApiOperation({ summary: 'Détail d\'une livraison' })
  @ApiParam({ name: 'id' })
  findOne(@Param('id') id: string, @FirebaseUser() fbUser: DecodedIdToken) {
    return this.deliveriesService.findOne(id, fbUser.uid);
  }

  /**
   * GET /deliveries/:id/assignments
   *
   * L'historique des livreurs d'une course : qui, quand, combien de temps,
   * pourquoi retiré, qui a réassigné. Aucune de ces questions n'avait de
   * réponse avant le journal — `Delivery.delivererId` ne porte que la main
   * courante, et une réassignation l'écrase.
   *
   * ⚠️ Cette route existe **aussi** pour rendre l'écriture observable : une
   * table qu'on remplit sans jamais la lire se dégrade en silence, jusqu'au
   * jour où on en a besoin — c'est-à-dire pendant un litige.
   *
   * Ni le livreur ni le client n'y ont accès (cf. `findAssignmentHistory`).
   */
  @Get(':id/assignments')
  @Roles('RESTAURATEUR', 'ADMIN')
  @ApiOperation({ summary: 'Historique des livreurs d\'une course' })
  @ApiParam({ name: 'id' })
  findAssignmentHistory(
    @Param('id') id: string,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.findAssignmentHistory(id, fbUser.uid);
  }

  /**
   * PATCH /deliveries/:id/status
   * Met à jour le statut d'une livraison
   */
  @Patch(':id/status')
  @Roles('RESTAURATEUR', 'ADMIN', 'LIVREUR')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mettre à jour le statut d\'une livraison' })
  @RequireSecondFactor()
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateDeliveryStatusDto,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.updateStatus(
      id,
      dto.status,
      fbUser.uid,
      dto.reason,
      dto.handoverCode,
    );
  }

  /**
   * PATCH /deliveries/:id/assign
   * Assigne un livreur à une livraison
   */
  @Patch(':id/assign')
  @Roles('RESTAURATEUR', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Assigner un livreur' })
  @RequireSecondFactor()
  assignDeliverer(
    @Param('id') id: string,
    @Body() dto: AssignDeliveryDto,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.assignDeliverer(id, dto.delivererId, fbUser.uid);
  }

  /**
   * POST /deliveries/:id/claim — dispatch FCFS. Le premier claim validé par
   * PostgreSQL gagne ; les autres reçoivent 409 `DELIVERY_ALREADY_TAKEN`.
   */
  @Post(':id/claim')
  @Roles('LIVREUR')
  // Un appui, pas une rafale : le rejeu du gagnant reste possible (200).
  @Throttle({ short: { limit: 3, ttl: 1000 }, long: { limit: 30, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accepter une commande prête (premier arrivé, premier servi)' })
  @ApiParam({ name: 'id' })
  claimDelivery(
    @Param('id') id: string,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.claims.claim(id, fbUser.uid);
  }

  /**
   * POST /deliveries/:id/abandon — « Je ne peux plus effectuer cette
   * livraison », avant la récupération seulement ; motif obligatoire.
   */
  @Post(':id/abandon')
  @Roles('LIVREUR')
  // Chaque désistement rediffuse la course à tous les livreurs : borné.
  @Throttle({ short: { limit: 1, ttl: 1000 }, long: { limit: 5, ttl: 3600000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rendre une mission acceptée, avant la récupération' })
  @ApiParam({ name: 'id' })
  abandonDelivery(
    @Param('id') id: string,
    @Body() dto: AbandonDeliveryDto,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.claims.abandon(id, fbUser.uid, dto.reason);
  }

  @Patch(':id/accept')
  @Roles('LIVREUR')
  @HttpCode(HttpStatus.OK)
  acceptDelivery(
    @Param('id') id: string,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.acceptDelivery(id, fbUser.uid);
  }

  /**
   * PATCH /deliveries/:id/decline
   *
   * Le livreur rend une mission qu'il n'a pas encore acceptée. La livraison
   * redevient assignable et le vendeur est prévenu.
   */
  @Patch(':id/decline')
  @Roles('LIVREUR')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refuser une mission non encore acceptée' })
  @ApiParam({ name: 'id' })
  declineDelivery(
    @Param('id') id: string,
    @Body() dto: DeclineDeliveryDto,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.declineDelivery(id, fbUser.uid, dto.reason);
  }

  /**
   * PATCH /deliveries/:id/pickup
   *
   * Le livreur confirme avoir récupéré le repas au restaurant. C'est ce geste
   * — et non l'acceptation de la mission — qui fait passer la commande en
   * EN_ROUTE et déclenche le « votre commande est en route » côté client.
   */
  @Patch(':id/pickup')
  @Roles('LIVREUR')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirmer la récupération du repas au restaurant' })
  @ApiParam({ name: 'id' })
  confirmPickup(
    @Param('id') id: string,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.confirmPickup(id, fbUser.uid);
  }

  /**
   * PATCH /deliveries/:id/location
   * Le livreur met à jour sa position GPS (uniquement EN_TRANSIT)
   */
  @Patch(':id/location')
  @Roles('LIVREUR')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mettre à jour la position GPS du livreur' })
  updateLocation(
    @Param('id') id: string,
    @Body() dto: UpdateLocationDto,
    @FirebaseUser() fbUser: DecodedIdToken,
  ) {
    return this.deliveriesService.updateLocation(id, dto.latitude, dto.longitude, dto.accuracy, fbUser.uid);
  }
}

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  OrderStatus,
  PaymentEventKind,
  PaymentEventOutcome,
  PaymentEventSource,
  Prisma,
} from '@prisma/client';
import * as Sentry from '@sentry/nestjs';

import { PrismaService } from '../../../prisma/prisma.service';
import { OrderPaymentConfirmedEvent } from '../../events/order-events';
import { OutboxService } from '../../outbox/outbox.service';
import { CreatePaymentDto } from '../dto/create-payment.dto';
import { PaymentProviderRegistry } from '../payment-provider.registry';
import {
  ManualPaymentInstructions,
  ProviderTransactionStatus,
  ProviderUnavailableError,
} from '../providers/payment-provider.interface';
import {
  PaymentEventService,
  guardSignalOutcome,
} from './payment-event.service';
import { OrderTransitionService } from '../../orders/order-transition.service';
import { OrderTransitionSource } from '../../orders/order-transition.types';
import { orderPaymentAllowed } from '../../orders/order-payment-policy';
import { lateReservationRefundDue } from '../../reservations/reservation-payment-link';

/** Ajouté à l'incident orphelin quand OD-06 a ouvert le remboursement. */
const LATE_RESERVATION_REFUND_NOTE =
  ' Commande liée à une réservation close : le remboursement intégral a été ' +
  'ouvert automatiquement (file des remboursements) — ne pas en ouvrir un second.';

/**
 * Traduction `PaymentEventSource` → `OrderTransitionSource`.
 *
 * Les deux vocabulaires ne se recouvrent pas : le premier décrit le cycle de vie
 * d'une transaction chez le prestataire, le second l'origine d'un geste sur une
 * commande. Fusionner les enums aurait forcé des valeurs fausses d'un côté ou de
 * l'autre — `INITIATION` n'est pas une origine, `ADMIN_APP` n'est pas un
 * événement de paiement.
 *
 * `INITIATION` devient `BACKEND` : une confirmation synchrone à la demande de
 * paiement vient bien du serveur, pas d'un callback.
 */
const ORDER_SOURCE_BY_PAYMENT_EVENT: Record<
  PaymentEventSource,
  OrderTransitionSource
> = {
  [PaymentEventSource.WEBHOOK]: 'WEBHOOK',
  [PaymentEventSource.CLIENT_POLL]: 'POLLING',
  [PaymentEventSource.RECONCILIATION]: 'CRON',
  [PaymentEventSource.INITIATION]: 'BACKEND',
  [PaymentEventSource.ADMIN]: 'ADMIN_APP',
};

/** Masque un numéro de téléphone pour les logs : garde les 2 derniers chiffres. */
export function maskPhone(phone?: string): string {
  if (!phone) return 'n/a';
  const trimmed = phone.trim();
  if (trimmed.length <= 2) return '***';
  return `***${trimmed.slice(-2)}`;
}

/**
 * Clé de comparaison d'un numéro payeur : les 9 derniers chiffres. Le même
 * téléphone arrive en `06…`, `2420…` ou `+242 06 …` selon le client.
 */
export function payerPhoneKey(phone: string): string {
  return phone.replace(/\D/g, '').slice(-9);
}

/** Masque une référence de transaction : garde les 4 derniers caractères. */
export function maskRef(ref?: string | null): string {
  if (!ref) return 'n/a';
  return ref.length <= 4 ? '****' : `****${ref.slice(-4)}`;
}

/**
 * `426 Upgrade Required` — absent de l'énumération `HttpStatus` de Nest, écrit
 * ici plutôt qu'en littéral au point d'usage.
 *
 * C'est le code exact de la situation : la requête est légitime, l'appelant est
 * authentifié et autorisé, mais son logiciel ne sait pas mener l'échange. Un
 * 400 laisserait croire à une saisie fautive, un 409 à un conflit d'état.
 */
const HTTP_UPGRADE_REQUIRED = 426;

export enum PaymentStatus {
  PENDING = 'PENDING',
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

/**
 * ⚠️ Ne PAS retyper la route sur une interface (fix H1) : une interface n'existe
 * pas au runtime, donc le ValidationPipe global ne valide rien. Le contrat HTTP
 * est porté par `dto/create-payment.dto.ts` ; ce type-ci n'est qu'un alias
 * interne pour les appels programmatiques.
 */
export type CreatePaymentRequest = CreatePaymentDto;

/** Issue d'un signal prestataire appliqué à un encaissement. */
export type ApplyOutcome = 'APPLIED' | 'DUPLICATE' | 'IGNORED' | 'MISMATCH';

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  /**
   * Plafond de tentatives d'encaissement par commande.
   *
   * Sans plafond, chaque `POST /payments` déclenche une demande facturée chez le
   * prestataire, et surtout un push USSD sur le téléphone saisi : un attaquant
   * pourrait harceler un tiers en boucle. Le throttle (1/s, 10/min) ralentit,
   * il ne borne pas.
   */
  private readonly maxAttempts: number;

  /**
   * Numéros distincts qu'un compte peut solliciter sur 24 h glissantes
   * (WSEC-06, audit du 28/11/2026). `maxAttempts` borne une commande ; rien ne
   * bornait le nombre de **téléphones tiers** qu'un compte pouvait faire
   * sonner, commande après commande.
   */
  private readonly maxPhonesPerDay: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly config: ConfigService,
    private readonly registry: PaymentProviderRegistry,
    private readonly events: PaymentEventService,
    private readonly outbox: OutboxService,
    // P0-4 : les deux passages `EN_ATTENTE → PAYER` de ce service passent par
    // le point d'écriture unique de `Order.status`, qui historise la transition
    // dans la même transaction.
    private readonly transitions: OrderTransitionService,
  ) {
    this.maxAttempts = Number(
      this.config.get<number>('PAYMENT_MAX_ATTEMPTS', 3),
    );
    this.maxPhonesPerDay = Number(
      this.config.get<number>('PAYMENT_MAX_PHONES_PER_DAY', 3),
    );
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Initiation
  // ══════════════════════════════════════════════════════════════════════════

  async createPayment(
    request: CreatePaymentRequest,
    firebaseUid: string,
    /**
     * Ce que le client déclare savoir faire, lu dans `X-Lilia-Payment-Flow`.
     * `undefined` = un client qui ne s'est pas annoncé, donc antérieur au
     * prestataire. Voir `assertClientHandlesProviderFlow`.
     */
    clientFlow?: string,
  ) {
    const order = await this.getPayableOrder(request.orderId, firebaseUid);

    // D-3 (10/10/2026) — aucun article en rupture ne se paie. Avant toute
    // demande au prestataire, et même pour une commande réglée en points.
    await this.assertItemsStillAvailable(order.id);

    // Fix M3 : une commande intégralement réglée en points de fidélité a un
    // total de 0. Aucun opérateur mobile money n'accepte un transfert nul :
    // on affichait « Envoyez 0 FCFA au … », rien n'était payable, et le cron
    // annulait la commande. Il n'y a rien à encaisser — on la marque payée.
    if (order.total <= 0) {
      return this.settleZeroAmountOrder(order);
    }

    await this.assertAttemptsRemaining(order.id);
    await this.assertPayerPhoneAllowed(order.userId, request.phoneNumber);

    const provider = this.registry.forNewTransaction();
    this.assertClientHandlesProviderFlow(provider.name, clientFlow);
    // ⚠️ Le montant vient de `order.total`, JAMAIS du corps de la requête —
    // `amount` a d'ailleurs été retiré du DTO pour que le contrat ne suggère
    // même pas le contraire.
    const amountXaf = Math.round(order.total);
    const method = request.method ?? order.paymentMethod;

    // L'identifiant prestataire est généré et PERSISTÉ AVANT l'appel : c'est ce
    // qui rend un rejeu sûr. Le regénérer à chaque tentative vaudrait un second
    // débit sur un simple timeout réseau.
    const payment = await this.acquireOrReusePendingPayment({
      orderId: order.id,
      amountXaf,
      phoneNumber: request.phoneNumber,
      method,
      providerName: provider.name,
    });

    // Une ligne réutilisée dont la demande a déjà été acceptée par le
    // prestataire ne doit pas en déclencher une seconde : le client attend
    // toujours devant son téléphone, et pawaPay répondrait DUPLICATE_IGNORED.
    if (payment.reused && payment.alreadySubmitted) {
      this.logger.log(
        `💰 Demande déjà en cours pour la commande ${order.id} — pas de nouvel envoi`,
      );
      return this.buildCreateResponse(payment.row, order, null);
    }

    let result: Awaited<ReturnType<typeof provider.createCollection>>;
    try {
      result = await provider.createCollection({
        paymentId: payment.row.id,
        providerTransactionId: payment.row.providerTransactionId!,
        amountXaf,
        currency: payment.row.currency,
        phoneNumber: request.phoneNumber,
        method,
        orderRef: this.orderRef(order.id),
        vendorName: order.restaurant.nom,
      });
    } catch (error) {
      if (error instanceof ProviderUnavailableError) {
        // La ligne reste PENDING avec son identifiant : le retry rejouera la
        // MÊME demande. On ne la marque surtout pas en échec — on ne sait pas
        // si le prestataire l'a reçue.
        this.logger.error(
          `💰 Prestataire injoignable — commande ${order.id}, paiement ${payment.row.id}`,
        );
        throw new HttpException(
          {
            message: error.message,
            code: 'PAYMENT_PROVIDER_UNAVAILABLE',
          },
          HttpStatus.BAD_GATEWAY,
        );
      }
      throw error;
    }

    await this.events.record({
      kind: PaymentEventKind.COLLECTION,
      provider: provider.name,
      externalId: payment.row.providerTransactionId!,
      source: PaymentEventSource.INITIATION,
      rawStatus: result.accepted
        ? result.duplicate
          ? 'DUPLICATE_IGNORED'
          : 'ACCEPTED'
        : 'REJECTED',
      payload: result.raw,
      paymentId: payment.row.id,
      outcome: result.accepted
        ? PaymentEventOutcome.APPLIED
        : PaymentEventOutcome.IGNORED,
    });

    if (!result.accepted) {
      // Refus définitif du prestataire : la ligne passe FAILED pour libérer
      // l'index partiel et permettre une nouvelle tentative. La commande, elle,
      // reste EN_ATTENTE — un échec de paiement n'annule jamais une commande.
      await this.markPaymentFailed(
        payment.row.id,
        result.failureCode,
        result.failureMessage,
      );
      throw new BadRequestException(
        result.failureMessage ??
          "Le paiement n'a pas pu être initié auprès de l'opérateur.",
      );
    }

    this.logger.log(
      `💰 Encaissement initié — commande ${order.id}, ${amountXaf} XAF, ` +
        `ref ${maskRef(payment.row.providerTransactionId)}, tel ${maskPhone(request.phoneNumber)}`,
    );

    return this.buildCreateResponse(
      payment.row,
      order,
      result.instructions ?? null,
    );
  }

  /**
   * Crée la tentative de paiement, ou réutilise celle en cours.
   *
   * ⚠️ **C'est ici que se joue l'absence de double débit.** La version
   * précédente faisait un `findFirst` puis un `create` : deux requêtes
   * concurrentes lisaient toutes deux « aucun paiement en attente » et créaient
   * chacune leur ligne — donc deux demandes au prestataire, donc deux débits.
   *
   * On tente désormais l'insertion **d'abord** et on rattrape le `P2002` levé
   * par l'index unique partiel `payments_order_pending_uq`. La base arbitre, et
   * elle ne peut pas se tromper : une seule des deux transactions gagne.
   */
  private async acquireOrReusePendingPayment(input: {
    orderId: string;
    amountXaf: number;
    phoneNumber: string;
    method: Prisma.PaymentCreateInput['method'];
    providerName: string;
  }) {
    const providerTransactionId = randomUUID();

    try {
      const row = await this.prisma.payment.create({
        data: {
          orderId: input.orderId,
          amount: input.amountXaf,
          currency: 'XAF',
          phoneNumber: input.phoneNumber,
          method: input.method,
          status: PaymentStatus.PENDING,
          provider: input.providerName,
          providerTransactionId,
          metadata: {},
        },
      });
      return { row, reused: false, alreadySubmitted: false };
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== 'P2002'
      ) {
        throw error;
      }

      const existing = await this.prisma.payment.findFirst({
        where: { orderId: input.orderId, status: PaymentStatus.PENDING },
      });
      if (!existing) {
        // La ligne concurrente a été résolue entre le conflit et la relecture.
        // Un 409 laisse le client réessayer proprement plutôt que de boucler.
        throw new ConflictException(
          'Un paiement vient d’être traité pour cette commande. Rechargez-la.',
        );
      }

      // Une tentative précédente a-t-elle déjà été soumise au prestataire ?
      const alreadySubmitted = await this.prisma.paymentEvent
        .findFirst({
          where: {
            paymentId: existing.id,
            source: PaymentEventSource.INITIATION,
            outcome: PaymentEventOutcome.APPLIED,
          },
          select: { id: true },
        })
        .then((event) => event !== null)
        .catch(() => false);

      this.logger.log(
        `💰 Paiement PENDING réutilisé pour la commande ${input.orderId} ` +
          `(soumis au prestataire : ${alreadySubmitted})`,
      );
      return { row: existing, reused: true, alreadySubmitted };
    }
  }

  private buildCreateResponse(
    payment: {
      id: string;
      amount: number;
      currency: string;
      method: string | null;
      provider: string;
    },
    order: { id: string },
    instructions: ManualPaymentInstructions | null,
  ) {
    return {
      paymentId: payment.id,
      orderId: order.id,
      status: PaymentStatus.PENDING,
      provider: payment.provider,
      method: payment.method,
      amount: payment.amount,
      currency: payment.currency,
      /**
       * Délai avant la première interrogation de statut. Le client attend
       * devant son téléphone : interroger trop tôt ne renvoie que du PENDING et
       * consomme sa data.
       */
      pollAfterMs: 3000,
      // Présentes uniquement en mode MANUAL.
      instructions: instructions ?? undefined,
      mode: this.registry.currentMode,
    };
  }

  /**
   * Commande à total nul (100 % points de fidélité) — fix M3.
   * Idempotent : rejouer l'appel renvoie le paiement existant.
   */
  private async settleZeroAmountOrder(order: {
    id: string;
    userId: string;
    restaurantId: string;
  }) {
    const existing = await this.prisma.payment.findFirst({
      where: { orderId: order.id, status: PaymentStatus.SUCCESS },
    });

    if (existing) {
      return {
        paymentId: existing.id,
        orderId: order.id,
        status: PaymentStatus.SUCCESS,
        provider: existing.provider,
        amount: 0,
        currency: 'XAF',
        mode: 'ZERO_AMOUNT',
        instructions: {
          message:
            'Commande intégralement réglée avec vos points de fidélité — rien à payer.',
          reference: existing.id.slice(-8).toUpperCase(),
          amount: 0,
          currency: 'XAF',
        },
      };
    }

    const { payment, outboxId } = await this.prisma.$transaction(async (tx) => {
      const created = await tx.payment.create({
        data: {
          orderId: order.id,
          amount: 0,
          currency: 'XAF',
          phoneNumber: '',
          status: PaymentStatus.SUCCESS,
          provider: 'MANUAL',
          completedAt: new Date(),
          metadata: { mode: 'zero_amount', reason: 'loyalty_points_only' },
        },
      });

      // Règlement intégral en points de fidélité : aucun mouvement d'argent,
      // mais c'est bien une transition de commande — elle doit laisser la même
      // trace que les autres. `SYSTEM` / `BACKEND` : personne n'a cliqué, c'est
      // le serveur qui a constaté un total nul.
      const { moved } = await this.transitions.tryTransition(tx, {
        orderId: order.id,
        from: OrderStatus.EN_ATTENTE,
        to: OrderStatus.PAYER,
        actor: 'SYSTEM',
        source: 'BACKEND',
        reason: 'Commande réglée intégralement en points de fidélité',
        data: { paidAt: new Date() },
      });
      if (!moved) {
        throw new ConflictException(
          'Le statut de la commande a changé. Rechargez la commande.',
        );
      }

      const enqueued = await this.enqueueOrderPaid(tx, order, created.id, 0);
      return { payment: created, outboxId: enqueued };
    });

    this.emitPaymentConfirmed(order, payment.id, 0, outboxId);

    return {
      paymentId: payment.id,
      orderId: order.id,
      status: PaymentStatus.SUCCESS,
      provider: 'MANUAL',
      amount: 0,
      currency: 'XAF',
      mode: 'ZERO_AMOUNT',
      instructions: {
        message:
          'Commande intégralement réglée avec vos points de fidélité — rien à payer.',
        reference: payment.id.slice(-8).toUpperCase(),
        amount: 0,
        currency: 'XAF',
      },
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Transition — LE point de passage unique
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Applique un statut annoncé par le prestataire.
   *
   * **Appelé par les trois sources** : le webhook, l'interrogation du client
   * (`GET /payments/:id/status`) et le cron de réconciliation. Un seul chemin,
   * donc un seul comportement — trois implémentations produiraient tôt ou tard
   * trois résultats différents sur la même transaction.
   *
   * Garanties :
   *  · le journal est écrit AVANT toute décision, y compris quand on refuse ;
   *  · le montant est contrôlé — un écart n'applique RIEN et ouvre un incident ;
   *  · la transition est conditionnée sur `status = PENDING` : le premier signal
   *    terminal gagne, les suivants sont des doublons sans effet, et un `FAILED`
   *    arrivé après un `COMPLETED` ne peut pas défaire un encaissement ;
   *  · l'obligation de notifier le vendeur est écrite DANS la transaction.
   */
  async applyCollectionProviderStatus(input: {
    paymentId: string;
    status: ProviderTransactionStatus;
    source: PaymentEventSource;
  }): Promise<ApplyOutcome> {
    const payment = await this.prisma.payment.findUnique({
      where: { id: input.paymentId },
      include: {
        order: {
          select: { id: true, userId: true, restaurantId: true, status: true },
        },
      },
    });

    if (!payment) return 'IGNORED';

    const eventId = await this.events.record({
      kind: PaymentEventKind.COLLECTION,
      provider: payment.provider,
      externalId: payment.providerTransactionId ?? payment.id,
      source: input.source,
      rawStatus: input.status.rawStatus,
      payload: input.status.raw,
      paymentId: payment.id,
    });

    // F-10 (audit du 28/10/2026) — le signal est enregistré `APPLIED` par
    // défaut AVANT d'être traité. Un traitement qui lève (base indisponible,
    // transaction annulée) laissait donc une ligne « appliquée » alors que rien
    // n'avait bougé, et le compteur de santé la prenait pour une preuve. Elle
    // est désormais marquée `FAILED_PROCESSING` ; l'erreur remonte inchangée
    // (le webhook répond 503 et pawaPay rejoue).
    return guardSignalOutcome(this.events, eventId, () =>
      this.applyRecordedCollectionStatus(payment, input, eventId),
    );
  }

  private async applyRecordedCollectionStatus(
    payment: {
      id: string;
      orderId: string;
      amount: number;
      currency: string;
      providerTransactionId: string | null;
      order: { id: string; userId: string; restaurantId: string };
    },
    input: { status: ProviderTransactionStatus; source: PaymentEventSource },
    eventId: string | null,
  ): Promise<ApplyOutcome> {
    // ── Statut non terminal : rien à décider ──────────────────────────────────
    if (input.status.state === 'PENDING') {
      await this.events.setOutcome(eventId, PaymentEventOutcome.IGNORED);
      return 'IGNORED';
    }

    // ── Contrôle du montant et de la devise ───────────────────────────────────
    const mismatch = this.detectMismatch(payment, input.status);
    if (mismatch) {
      await this.events.setOutcome(eventId, PaymentEventOutcome.MISMATCH);
      this.logger.error(
        `🚨 [PAIEMENT] Incohérence de montant — paiement ${payment.id}, ${mismatch}`,
      );
      Sentry.captureMessage(
        `payment.mismatch — paiement ${payment.id} : ${mismatch}`,
        'error',
      );
      await this.openMismatchIncident(payment.id, payment.orderId, mismatch);
      return 'MISMATCH';
    }

    if (input.status.state === 'FAILED') {
      const applied = await this.markPaymentFailed(
        payment.id,
        input.status.failureCode,
        input.status.failureMessage,
      );
      await this.events.setOutcome(
        eventId,
        applied ? PaymentEventOutcome.APPLIED : PaymentEventOutcome.DUPLICATE,
      );
      if (applied) {
        this.eventEmitter.emit('order.payment.failed', {
          orderId: payment.orderId,
          userId: payment.order.userId,
          paymentId: payment.id,
          reason:
            input.status.failureMessage ??
            input.status.failureCode ??
            'Paiement refusé par l’opérateur',
        });
      }
      return applied ? 'APPLIED' : 'DUPLICATE';
    }

    // ── Succès ────────────────────────────────────────────────────────────────
    return this.confirmCollection(payment, input.status, eventId, input.source);
  }

  private async confirmCollection(
    payment: {
      id: string;
      orderId: string;
      amount: number;
      providerTransactionId: string | null;
      order: { id: string; userId: string; restaurantId: string };
    },
    status: ProviderTransactionStatus,
    eventId: string | null,
    source: PaymentEventSource,
  ): Promise<ApplyOutcome> {
    let outboxId: string | null = null;
    let orderMoved = false;
    let refundQueued = false;

    const claimed = await this.prisma.$transaction(async (tx) => {
      // Seul le premier signal terminal transite. `count === 0` ⇒ rejeu.
      const payClaim = await tx.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: {
          status: PaymentStatus.SUCCESS,
          completedAt: new Date(),
          failureCode: null,
          failureMessage: null,
          providerTransactionId: payment.providerTransactionId,
          metadata: {
            providerTransactionId: status.providerTransactionId ?? null,
            confirmedFrom: status.rawStatus,
          },
        },
      });
      if (payClaim.count === 0) return false;

      // `tryTransition` et non `transition` : une commande qui n'est plus
      // `EN_ATTENTE` au moment où l'encaissement aboutit n'est pas une erreur
      // HTTP — c'est un litige, traité plus bas (`payment.orphan`). Lever ici
      // annulerait la confirmation du paiement, c'est-à-dire perdrait la trace
      // d'un débit qui a bien eu lieu.
      //
      // La ligne d'historique n'est écrite que si la commande a bougé, et le
      // verrou `WHERE status = EN_ATTENTE` garantit qu'une seule des trois
      // sources (webhook, sondage, cron) l'écrit — les deux autres lisent
      // `count === 0` et ressortent en `DUPLICATE`.
      const { moved } = await this.transitions.tryTransition(tx, {
        orderId: payment.orderId,
        from: OrderStatus.EN_ATTENTE,
        to: OrderStatus.PAYER,
        actor: 'SYSTEM',
        source: ORDER_SOURCE_BY_PAYMENT_EVENT[source],
        data: { paidAt: new Date() },
      });
      orderMoved = moved;

      if (orderMoved) {
        // L'obligation de prévenir le vendeur est écrite DANS la transaction :
        // si la commande est payée, la notification est due. C'est aussi le
        // moment — et non `order.created` — parce qu'une commande non payée
        // n'a pas à déranger un vendeur.
        outboxId = await this.enqueueOrderPaid(
          tx,
          payment.order,
          payment.id,
          payment.amount,
        );
      } else {
        // Lot 4 (OD-06) — réservation close entre-temps : remboursement dû,
        // écrit avec l'encaissement.
        const due = await lateReservationRefundDue(tx, payment.orderId);
        if (due) {
          await this.outbox.enqueueInTransaction(tx, due);
          refundQueued = true;
        }
      }
      return true;
    });

    if (!claimed) {
      // ⚠️ `count === 0` ne suffit PAS à conclure au rejeu — audit du
      // 21/09/2026, reproduit sur un PostgreSQL réel.
      //
      // Deux situations opposées produisent le même compteur :
      //
      //  · la ligne est déjà `SUCCESS` → rejeu **bénin**. Le webhook de pawaPay
      //    est rejoué pendant 15 minutes, et le sondage client comme le cron
      //    peuvent arriver en même temps : c'est le cas nominal, il ne doit
      //    rien déclencher.
      //
      //  · la ligne est `FAILED` ou `CANCELLED` → **le prestataire contredit
      //    notre conclusion locale**. L'argent est parti, la commande n'existe
      //    plus. C'est exactement ce que produit l'expiration d'une commande
      //    (`OrderLifecycleService.expireUnpaidOrder` clôt les `Payment`
      //    PENDING en `CANCELLED`) suivie d'une confirmation tardive.
      //
      // Les confondre rendait le second cas **totalement silencieux** : pas
      // d'incident, pas d'alerte, pas de remboursement ouvert, et pour seule
      // trace une ligne `PaymentEvent` `DUPLICATE` indiscernable d'un rejeu.
      const current = await this.prisma.payment.findUnique({
        where: { id: payment.id },
        select: { status: true },
      });

      // On ne conclut à la contradiction que sur un statut local **terminal et
      // négatif**, jamais par défaut. Un `SUCCESS` est le rejeu nominal ; un
      // `PENDING` relu (ou une ligne introuvable) est une ambiguïté, pas une
      // preuve — et ouvrir un incident CRITICAL sur une ambiguïté apprendrait
      // à l'exploitation à ignorer ces incidents, ce qui coûterait plus cher
      // que le silence qu'on corrige ici.
      const contradicted =
        current?.status === PaymentStatus.FAILED ||
        current?.status === PaymentStatus.CANCELLED;

      if (!contradicted) {
        await this.events.setOutcome(eventId, PaymentEventOutcome.DUPLICATE);
        return 'DUPLICATE';
      }

      await this.events.setOutcome(eventId, PaymentEventOutcome.MISMATCH);
      this.logger.error(
        `🚨 [PAIEMENT] Confirmation tardive sur un encaissement clos — paiement ${payment.id} ` +
          `(local: ${current?.status ?? 'introuvable'}), commande ${payment.orderId}`,
      );
      Sentry.captureMessage(
        `payment.resurrected — encaissement ${payment.id} confirmé COMPLETED alors que local=${current?.status}`,
        'error',
      );
      // Revue du 18/11 : une erreur ici ne doit pas empêcher l'incident.
      const restored = await this.restoreLateReservationPayment(
        payment.id,
        payment.orderId,
        current.status,
      ).catch((error: unknown) => {
        this.logger.error(
          `Remboursement automatique non ouvert (paiement ${payment.id}) : ${(error as Error).message}`,
        );
        Sentry.captureException(error);
        return false;
      });
      await this.openOrphanIncident(
        payment.id,
        payment.orderId,
        payment.amount,
        `Le prestataire a confirmé cet encaissement alors qu'il avait été clos localement ` +
          `(statut ${current?.status ?? 'introuvable'}). Le débit a bien eu lieu.` +
          (restored ? LATE_RESERVATION_REFUND_NOTE : ''),
      );
      this.eventEmitter.emit('payment.orphaned', {
        orderId: payment.orderId,
        paymentId: payment.id,
        amount: payment.amount,
      });
      return 'MISMATCH';
    }

    await this.events.setOutcome(eventId, PaymentEventOutcome.APPLIED);

    if (!orderMoved) {
      // Le paiement a abouti mais la commande n'était plus en attente : expirée
      // par le cron, ou annulée. On ne force AUCUNE transition — l'argent
      // existe, la commande non : c'est un litige, pas un cas nominal.
      this.logger.error(
        `🚨 [PAIEMENT] Encaissement sur commande non payable — paiement ${payment.id}, commande ${payment.orderId}`,
      );
      Sentry.captureMessage(
        `payment.orphan — encaissement ${payment.id} sur commande ${payment.orderId} hors EN_ATTENTE`,
        'error',
      );
      await this.openOrphanIncident(
        payment.id,
        payment.orderId,
        payment.amount,
        "La commande n'était plus en attente de paiement (expirée ou annulée) " +
          'au moment où le prestataire a confirmé.' +
          (refundQueued ? LATE_RESERVATION_REFUND_NOTE : ''),
      );
      this.eventEmitter.emit('payment.orphaned', {
        orderId: payment.orderId,
        paymentId: payment.id,
        amount: payment.amount,
      });
      return 'APPLIED';
    }

    this.emitPaymentConfirmed(
      payment.order,
      payment.id,
      payment.amount,
      outboxId,
    );
    this.logger.log(
      `💰 [PAIEMENT] ✅ Confirmé — commande ${payment.orderId}, ${payment.amount} XAF`,
    );
    return 'APPLIED';
  }

  /**
   * Écart entre ce qu'on a demandé et ce que le prestataire annonce.
   *
   * On compare le montant **et** la devise. Un prestataire qui confirme un autre
   * montant que celui enregistré signale soit une erreur de son côté, soit une
   * requête forgée : dans les deux cas, on ne conclut rien.
   *
   * Une tolérance d'un franc absorbe les arrondis de représentation (les
   * montants voyagent en chaîne décimale), sans laisser passer d'écart réel.
   */
  private detectMismatch(
    payment: { amount: number; currency: string },
    status: ProviderTransactionStatus,
  ): string | null {
    if (status.currency && status.currency !== payment.currency) {
      return `devise attendue ${payment.currency}, reçue ${status.currency}`;
    }
    if (status.amountXaf === undefined) {
      // Le prestataire n'annonce pas de montant : on ne peut pas contrôler, mais
      // on ne bloque pas — le contrôle est une défense supplémentaire, pas la
      // seule (l'identifiant de transaction est déjà unique et généré par nous).
      return null;
    }
    const expected = Math.round(payment.amount);
    if (Math.abs(status.amountXaf - expected) > 1) {
      return `montant attendu ${expected}, reçu ${status.amountXaf}`;
    }
    return null;
  }

  /**
   * Ouvre l'incident « argent encaissé, commande non honorable ».
   *
   * ⚠️ **Écrit ici, dans le service, et non plus dans un `@OnEvent`.**
   * `applyCollectionProviderStatus` est appelé depuis le webhook (processus
   * web) **et** depuis `PaymentReconciliationService` (processus worker). Or le
   * graphe du worker ne contient aucun listener : `WorkerModule` n'enregistre
   * que `EventEmitterModule`, jamais `PayoutListener`. Un orphelin détecté par
   * le cron n'ouvrait donc **aucun** incident — c'est-à-dire précisément dans le
   * cas où personne ne regarde, puisqu'aucun humain n'a déclenché l'appel.
   *
   * L'événement `payment.orphaned` continue d'être émis pour qui voudrait y
   * réagir ; il ne porte simplement plus l'obligation d'ouvrir l'incident.
   */
  private async openOrphanIncident(
    paymentId: string,
    orderId: string,
    amount: number,
    detail: string,
  ) {
    await this.prisma.incident
      .create({
        data: {
          type: 'REFUND_REQUEST',
          severity: 'CRITICAL',
          title: 'Encaissement sur une commande non honorable',
          description:
            `Un paiement de ${Math.round(amount)} FCFA a été confirmé par le prestataire sur la ` +
            `commande ${orderId}. ${detail} La commande ne sera pas honorée : ouvrir un remboursement.`,
          orderId,
          metadata: { paymentId, amount },
        },
      })
      .catch((error) =>
        this.logger.error(
          `Incident d'encaissement orphelin non créé : ${(error as Error).message}`,
        ),
      );
  }

  /**
   * Lot 4 (4B-2, OD-06) — confirmation tardive d'un encaissement clos
   * localement (`CANCELLED` à l'expiration de la réservation, ou `FAILED`)
   * sur une commande liée à une réservation close.
   *
   * Le remboursement ne s'exécute que depuis un encaissement `SUCCESS`
   * (`RefundExecutionService`) : le paiement reprend donc le statut que le
   * prestataire vient d'affirmer (règle 3 — c'est son verdict, pas un geste
   * client), et l'obligation `order.refund_due` est écrite dans la même
   * transaction. La commande et la réservation ne bougent pas. Un rejeu lit
   * ensuite `SUCCESS` et ressort en `DUPLICATE`, sans second remboursement.
   * Une commande ordinaire n'est pas concernée : `false`, incident seul.
   */
  private async restoreLateReservationPayment(
    paymentId: string,
    orderId: string,
    localStatus: Prisma.PaymentGetPayload<object>['status'],
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const due = await lateReservationRefundDue(tx, orderId);
      if (!due) return false;
      const { count } = await tx.payment.updateMany({
        where: { id: paymentId, status: localStatus },
        data: { status: PaymentStatus.SUCCESS, completedAt: new Date() },
      });
      if (count !== 1) return false;
      await this.outbox.enqueueInTransaction(tx, due);
      return true;
    });
  }

  private async openMismatchIncident(
    paymentId: string,
    orderId: string,
    detail: string,
  ) {
    await this.prisma.incident
      .create({
        data: {
          type: 'PAYMENT_FAILED',
          severity: 'CRITICAL',
          title: 'Incohérence de montant sur un encaissement',
          description:
            `Le prestataire a annoncé un statut terminal avec un montant ou une devise ` +
            `différents de ceux enregistrés (${detail}). Aucune transition n'a été appliquée. ` +
            `Vérifier auprès du prestataire avant toute action manuelle.`,
          orderId,
          metadata: { paymentId, detail },
        },
      })
      .catch((error) =>
        this.logger.error(
          `Incident d'incohérence non créé : ${(error as Error).message}`,
        ),
      );
  }

  /**
   * Passe un encaissement en échec. Conditionné sur `PENDING` : un paiement déjà
   * résolu n'est jamais réécrit.
   *
   * **La commande n'est pas touchée.** Elle reste `EN_ATTENTE`, donc payable —
   * c'est ce qui rend le retry possible.
   */
  private async markPaymentFailed(
    paymentId: string,
    failureCode?: string,
    failureMessage?: string,
  ): Promise<boolean> {
    const claimed = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: PaymentStatus.PENDING },
      data: {
        status: PaymentStatus.FAILED,
        completedAt: new Date(),
        failureCode: failureCode ?? null,
        failureMessage: failureMessage ?? null,
      },
    });
    return claimed.count > 0;
  }

  private async enqueueOrderPaid(
    tx: Prisma.TransactionClient,
    order: { id: string; userId: string; restaurantId: string },
    paymentId: string,
    amount: number,
  ): Promise<string> {
    return this.outbox.enqueueInTransaction(tx, {
      type: 'order.paid',
      aggregateId: order.id,
      payload: {
        orderId: order.id,
        userId: order.userId,
        restaurantId: order.restaurantId,
        paymentId,
        amount,
      },
    });
  }

  private emitPaymentConfirmed(
    order: { id: string; userId: string; restaurantId: string },
    paymentId: string,
    amount: number,
    outboxId: string | null,
  ) {
    this.eventEmitter.emit(
      'order.payment.confirmed',
      new OrderPaymentConfirmedEvent(
        order.id,
        order.userId,
        order.restaurantId,
        paymentId,
        amount,
      ),
    );
    if (outboxId) {
      this.eventEmitter.emit('order.paid', {
        orderId: order.id,
        userId: order.userId,
        restaurantId: order.restaurantId,
        paymentId,
        amount,
        outboxId,
      });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Consultation
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Statut d'un encaissement.
   *
   * Un statut **terminal est lu en base**, sans appeler le prestataire : la
   * vérité est déjà connue, et l'application interroge cette route toutes les
   * trois secondes pendant que le client attend.
   */
  async checkPaymentStatus(paymentId: string, firebaseUid?: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { order: { select: { userId: true, status: true } } },
    });
    if (!payment) throw new NotFoundException('Paiement introuvable.');

    if (firebaseUid) {
      await this.assertPaymentAccess(payment.order.userId, firebaseUid);
    }

    if (payment.status !== PaymentStatus.PENDING) {
      return this.toStatusResponse(payment);
    }

    const provider = this.registry.forStoredProvider(payment.provider);
    if (!payment.providerTransactionId || !provider.supportsCollection) {
      // Mode manuel : la vérité est la ligne en base, que seul un administrateur
      // fait avancer. Interroger un prestataire n'aurait aucun sens (l'ancienne
      // implémentation appelait MTN avec une référence nulle et avalait l'erreur).
      return this.toStatusResponse(payment);
    }

    try {
      const status = await provider.getCollectionStatus(
        payment.providerTransactionId,
      );
      if (status) {
        await this.applyCollectionProviderStatus({
          paymentId: payment.id,
          status,
          source: PaymentEventSource.CLIENT_POLL,
        });
      }
    } catch (error) {
      // Une interrogation qui échoue ne doit pas casser l'écran d'attente du
      // client : on rend le dernier état connu.
      this.logger.warn(
        `Interrogation du prestataire échouée pour ${paymentId} : ${(error as Error).message}`,
      );
    }

    const refreshed = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });
    return this.toStatusResponse(refreshed);
  }

  /**
   * Dernière tentative d'encaissement d'une commande, ou `null`.
   *
   * Existe pour que le client **retrouve** un paiement en cours après un
   * rechargement de page : sans elle, la seule façon de savoir où en est un
   * encaissement serait de rejouer `POST /payments`, c'est-à-dire d'utiliser une
   * écriture pour une lecture. C'est acceptable sur mobile (l'écran d'attente ne
   * disparaît pas), ça ne l'est pas sur le web, où F5 est un geste ordinaire.
   *
   * Lecture pure : ne crée rien, n'interroge pas le prestataire, ne fait avancer
   * aucun statut. Le rafraîchissement d'un `PENDING` reste le travail de
   * `GET /payments/:id/status`.
   */
  async findLatestForOrder(orderId: string, firebaseUid: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true },
    });
    if (!order) throw new NotFoundException('Commande introuvable.');
    await this.assertPaymentAccess(order.userId, firebaseUid);

    // Le plus récent : une commande peut porter plusieurs tentatives (échec puis
    // reprise), et c'est la dernière qui décrit l'état courant.
    const payment = await this.prisma.payment.findFirst({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
    });

    return payment ? this.toStatusResponse(payment) : null;
  }

  private toStatusResponse(payment: {
    id: string;
    status: string;
    amount: number;
    currency: string;
    method: string | null;
    provider: string;
    failureCode: string | null;
    failureMessage: string | null;
    completedAt: Date | null;
    createdAt: Date;
    orderId: string;
  }) {
    return {
      paymentId: payment.id,
      orderId: payment.orderId,
      status: payment.status,
      amount: payment.amount,
      currency: payment.currency,
      // `method` et `provider` disent au client CE QU'IL DOIT FAIRE : valider une
      // demande sur son téléphone, ou composer un virement. Sans eux, l'écran
      // d'attente devrait le deviner à partir du mode global, qui n'est pas
      // forcément celui sous lequel CE paiement a été ouvert.
      method: payment.method ?? undefined,
      provider: payment.provider,
      failureCode: payment.failureCode ?? undefined,
      failureMessage: payment.failureMessage ?? undefined,
      completedAt: payment.completedAt ?? undefined,
      createdAt: payment.createdAt,
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Chemins d'administration — mode MANUAL
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Confirmation manuelle par un administrateur (mode MANUAL).
   *
   * Conservée telle quelle : c'est le chemin de production actuel et le filet en
   * cas de panne du prestataire. Elle passe désormais par
   * `applyCollectionProviderStatus`, donc par les mêmes garanties que le webhook.
   */
  /**
   * Interdit les gestes manuels sur un encaissement confié à un prestataire.
   *
   * ⚠️ **C'est la garde qui empêche de fabriquer de l'argent.** `confirm` fait
   * passer la commande à `PAYER` et notifie le vendeur ; l'appliquer à un dépôt
   * pawaPay encore en vol déclarerait payée une commande pour laquelle rien n'a
   * été débité, et le `FAILED` qui arriverait ensuite ne pourrait plus rien
   * défaire (le premier statut terminal gagne, par construction).
   *
   * Symétriquement, `reject` sur un dépôt en vol le fige en `CANCELLED` : le
   * `COMPLETED` suivant serait compté comme doublon, le client aurait payé et sa
   * commande ne serait jamais confirmée.
   *
   * Le discriminant est le **provider stocké sur la ligne**, pas le mode
   * courant : un paiement ouvert en mode MANUAL reste confirmable à la main
   * même après bascule en PAWAPAY — c'est exactement ce qu'on veut, sinon la
   * bascule laisserait des virements réels sans moyen de les acter.
   */
  private assertManualPayment(payment: { provider: string }, action: string) {
    if (payment.provider === 'MANUAL') return;
    throw new ConflictException({
      message:
        `Ce paiement est traité par ${payment.provider} : il ne peut pas être ` +
        `${action} à la main. Utilisez « Réconcilier » pour interroger ` +
        `l'opérateur — lui seul sait si l'argent est arrivé.`,
      code: 'PAYMENT_NOT_MANUAL',
    });
  }

  async confirmManualPayment(paymentId: string) {
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { order: true },
    });

    this.assertManualPayment(payment, 'confirmé');

    if (payment.status !== PaymentStatus.PENDING) {
      throw new BadRequestException('Paiement déjà traité');
    }

    // Fix H2 : refuser de confirmer un virement sur une commande qui n'attend
    // plus de paiement. Sans cette garde, l'administrateur ressuscitait une
    // commande annulée dont le stock avait été rendu et les points recrédités.
    if (payment.order.status !== OrderStatus.EN_ATTENTE) {
      throw new ConflictException(
        `Cette commande n'attend plus de paiement (statut : ${payment.order.status}). ` +
          `Si le client a réellement payé, traitez-le par la procédure de remboursement.`,
      );
    }

    const outcome = await this.applyCollectionProviderStatus({
      paymentId,
      status: {
        state: 'SUCCESS',
        rawStatus: 'MANUAL_CONFIRMED',
        amountXaf: Math.round(payment.amount),
        currency: payment.currency,
        raw: { confirmedBy: 'admin' },
      },
      // F-10 — c'est un geste humain, pas un callback : enregistré `WEBHOOK`,
      // il comptait comme une preuve que le webhook prestataire fonctionnait.
      source: PaymentEventSource.ADMIN,
    });

    if (outcome === 'DUPLICATE') {
      throw new ConflictException('Paiement déjà traité');
    }

    return { message: 'Paiement confirmé manuellement' };
  }

  /**
   * Rejet manuel (mode MANUAL) — l'administrateur n'a pas retrouvé le virement.
   * La commande reste `EN_ATTENTE` : le client peut réessayer.
   */
  async rejectManualPayment(paymentId: string, reason?: string) {
    const payment = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: { order: true },
    });

    this.assertManualPayment(payment, 'rejeté');

    if (payment.status !== PaymentStatus.PENDING) {
      throw new BadRequestException('Paiement déjà traité');
    }

    const rejectionReason = reason?.trim() || 'Virement non retrouvé';

    const claimed = await this.prisma.payment.updateMany({
      where: { id: paymentId, status: PaymentStatus.PENDING },
      data: {
        status: PaymentStatus.CANCELLED,
        completedAt: new Date(),
        failureCode: 'ADMIN_REJECTED',
        failureMessage: rejectionReason,
      },
    });
    if (claimed.count === 0) {
      throw new ConflictException('Paiement déjà traité');
    }

    this.eventEmitter.emit('order.payment.failed', {
      orderId: payment.orderId,
      userId: payment.order.userId,
      paymentId: payment.id,
      reason: rejectionReason,
    });

    return { message: 'Paiement rejeté' };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // Garde-fous
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Décision D-3 (10/10/2026) : **aucun article en rupture ne se paie**, chez
   * tous les vendeurs, restaurants compris.
   *
   * Le panier et le checkout refusent déjà un article retiré ou indisponible ;
   * restait l'intervalle entre le checkout et ce paiement. Un vendeur qui
   * marquait un article indisponible entre les deux laissait le client être
   * débité, puis remboursé en entier au refus de la commande.
   *
   * Deux choses ne sont **pas** revérifiées, délibérément :
   *  - le **stock** : il est réservé à cette commande depuis le checkout ;
   *  - la **fenêtre horaire** : payer deux minutes après la fin du créneau
   *    d'une commande acceptée au checkout n'est pas une rupture.
   *
   * La commande n'est pas touchée (décision Q-D3 a) : elle reste `EN_ATTENTE`,
   * le client l'annule ou le cron d'expiration rend le stock. `code` stable
   * pour que les clients distinguent ce refus d'un échec de paiement.
   */
  private async assertItemsStillAvailable(orderId: string) {
    const items = await this.prisma.orderItem.findMany({
      where: { orderId },
      select: {
        product: { select: { nom: true, isAvailable: true, deletedAt: true } },
        menu: { select: { nom: true, isActive: true } },
      },
    });

    const unavailable = new Set<string>();
    for (const item of items) {
      if (item.menu && !item.menu.isActive) {
        unavailable.add(item.menu.nom);
      } else if (item.product.deletedAt || !item.product.isAvailable) {
        unavailable.add(item.product.nom);
      }
    }
    if (unavailable.size === 0) return;

    const names = [...unavailable];
    throw new ConflictException({
      code: 'ORDER_ITEMS_UNAVAILABLE',
      message:
        `${names.length > 1 ? 'Ces articles ne sont' : 'Cet article n’est'} plus disponible${names.length > 1 ? 's' : ''} : ` +
        `${names.join(', ')}. Aucun paiement n'a été demandé. ` +
        'Annulez cette commande et repassez-la sans ces articles.',
      unavailableItems: names,
    });
  }

  private async getPayableOrder(orderId: string, firebaseUid: string) {
    const user = await this.prisma.user.findUnique({ where: { firebaseUid } });
    if (!user) throw new NotFoundException('Utilisateur non trouvé');

    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: { select: { nom: true } } },
    });
    if (!order) throw new NotFoundException('Commande introuvable');
    if (order.userId !== user.id && user.role !== 'ADMIN') {
      throw new ForbiddenException(
        "Vous n'êtes pas autorisé à payer cette commande",
      );
    }
    // Lot 3 — « accepter puis payer » : rien ne s'encaisse avant l'accord du
    // vendeur. Refusé AVANT tout appel au prestataire (aucune demande USSD).
    if (order.status === OrderStatus.DEMANDE_ENVOYEE) {
      throw new ConflictException({
        message:
          'La boutique n’a pas encore accepté votre commande : vous pourrez payer dès son accord.',
        code: 'ORDER_AWAITING_VENDOR',
      });
    }
    if (order.status !== OrderStatus.EN_ATTENTE) {
      throw new BadRequestException(
        `Commande non payable dans le statut actuel : ${order.status}`,
      );
    }
    // Lot 3 — la fenêtre de paiement d'une demande acceptée est close : le
    // cron annulera la commande et rendra le stock. Encaisser maintenant
    // payerait une commande que le vendeur ne prépare plus.
    if (
      order.orderFlow === 'ACCEPT_FIRST' &&
      order.paymentDueAt &&
      order.paymentDueAt <= new Date()
    ) {
      throw new ConflictException({
        message:
          'Le délai de paiement de cette commande est dépassé : elle va être annulée. Repassez commande si vous le souhaitez.',
        code: 'PAYMENT_WINDOW_CLOSED',
      });
    }
    if (!orderPaymentAllowed(order)) {
      throw new ConflictException({
        message: 'La boutique n’a pas encore accepté votre commande.',
        code: 'ORDER_AWAITING_VENDOR',
      });
    }
    return order;
  }

  /**
   * Refuse d'ouvrir un encaissement prestataire à un client qui ne sait pas le
   * conduire.
   *
   * **Le problème réel.** Les deux flux ne demandent pas la même chose au
   * client. En mode `MANUAL`, il compose un virement vers un numéro que le
   * serveur lui donne. Avec un prestataire, il n'a **rien** à composer : une
   * demande arrive sur son téléphone et il saisit son code. Un client écrit
   * pour le premier flux et branché sur le second affiche sa modale de
   * virement avec `instructions.phone` vide — ses libellés (« Numero MTN
   * Mobile Money ») sont compilés dans le binaire, aucune réponse serveur ne
   * peut les rendre justes.
   *
   * On ne peut donc pas rattraper ces clients ; on peut seulement **ne pas les
   * engager**. Sans cette garde, `POST /payments` déclenche une vraie demande
   * USSD sur le téléphone du client, dont son application ne lui parle jamais,
   * puis lui affiche un numéro de virement vide. Avec elle, il reçoit une
   * erreur claire **avant** que le prestataire ne soit appelé — sa commande
   * reste intacte et le cron d'expiration la libérera.
   *
   * **Pourquoi une capacité et non une version.** `X-Lilia-Payment-Flow:
   * provider` dit ce que le client sait faire ; un numéro de version obligerait
   * à maintenir une table de correspondance qui se périmerait, et à la tenir à
   * jour pour trois applications distinctes.
   *
   * ⚠️ Ce n'est **pas** un contrôle de sécurité : l'en-tête est déclaratif et
   * falsifiable. Un client qui ment ne casse que son propre écran.
   *
   * **La garde ne se déclenche jamais en mode MANUAL** — les clients existants
   * y fonctionnent parfaitement. C'est ce qui rend la bascule sûre dans les
   * deux sens : repasser en `MANUAL` les débloque, passer en `PAWAPAY` les
   * arrête proprement au lieu de les laisser échouer en silence.
   */
  private assertClientHandlesProviderFlow(
    providerName: string,
    clientFlow: string | undefined,
  ) {
    if (providerName === 'MANUAL') return;
    if (clientFlow?.trim().toLowerCase() === 'provider') return;

    this.logger.warn(
      `💰 Encaissement refusé — client sans capacité « provider » ` +
        `(en-tête reçu : ${clientFlow ?? 'absent'}), rail ${providerName}`,
    );
    throw new HttpException(
      {
        message:
          'Votre version de Lilia Food ne gère pas encore ce mode de paiement. ' +
          'Mettez à jour l’application, puis reprenez le paiement depuis ' +
          '« Mes commandes ». Ne faites aucun virement.',
        code: 'CLIENT_UPGRADE_REQUIRED',
      },
      HTTP_UPGRADE_REQUIRED,
    );
  }

  /** Plafond de tentatives — voir `maxAttempts`. */
  private async assertAttemptsRemaining(orderId: string) {
    if (this.maxAttempts <= 0) return;
    const failed = await this.prisma.payment.count({
      where: {
        orderId,
        status: { in: [PaymentStatus.FAILED, PaymentStatus.CANCELLED] },
      },
    });
    if (failed >= this.maxAttempts) {
      throw new BadRequestException(
        `Trop de tentatives de paiement sur cette commande (${failed}). ` +
          'Elle sera annulée automatiquement ; vous pourrez la repasser.',
      );
    }
  }

  /**
   * Plafond de numéros distincts — voir `maxPhonesPerDay`.
   *
   * Un numéro **déjà** sollicité par ce compte dans la fenêtre passe toujours :
   * une reprise après échec sur le même téléphone ne doit jamais être bloquée.
   * La comparaison porte sur les 9 derniers chiffres, pour qu'un même numéro
   * saisi avec ou sans indicatif compte une seule fois.
   */
  private async assertPayerPhoneAllowed(userId: string, phoneNumber: string) {
    if (this.maxPhonesPerDay <= 0) return;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await this.prisma.payment.findMany({
      where: { createdAt: { gte: since }, order: { userId } },
      select: { phoneNumber: true },
      distinct: ['phoneNumber'],
      take: 50,
    });
    const known = new Set(recent.map((p) => payerPhoneKey(p.phoneNumber)));
    if (
      known.has(payerPhoneKey(phoneNumber)) ||
      known.size < this.maxPhonesPerDay
    ) {
      return;
    }
    throw new HttpException(
      {
        message:
          'Trop de numéros différents utilisés pour payer aujourd’hui. ' +
          'Payez avec un numéro déjà utilisé, ou réessayez demain.',
        code: 'PAYMENT_PHONE_LIMIT',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async assertPaymentAccess(orderUserId: string, firebaseUid: string) {
    const user = await this.prisma.user.findUnique({ where: { firebaseUid } });
    if (!user) throw new NotFoundException('Utilisateur non trouvé');
    if (user.role !== 'ADMIN' && user.id !== orderUserId) {
      throw new ForbiddenException('Accès au paiement refusé');
    }
  }

  /** Référence courte affichée au client et transmise au prestataire. */
  private orderRef(orderId: string): string {
    return orderId.slice(-6).toUpperCase();
  }

  /**
   * Retrouve un encaissement par sa référence prestataire — utilisé par le
   * webhook. L'index unique `(provider, providerTransactionId)` garantit qu'au
   * plus une ligne correspond.
   */
  async findByProviderTransactionId(provider: string, externalId: string) {
    return this.prisma.payment.findFirst({
      where: { provider, providerTransactionId: externalId },
    });
  }
}

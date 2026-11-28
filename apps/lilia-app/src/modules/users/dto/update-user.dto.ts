/* eslint-disable prettier/prettier */
import { IsOptional, IsString, IsUrl, Matches, MaxLength } from 'class-validator';

/** Hôtes d'où une photo de profil peut provenir. */
export const AVATAR_HOSTS: (string | RegExp)[] = [
  'res.cloudinary.com',
  'firebasestorage.googleapis.com',
  /^lh\d+\.googleusercontent\.com$/,
];

/**
 * Bornes ajoutées (fix M20 — audit du 28/08/2026) : `nom` et `phone` étaient
 * de simples `@IsString()`. Un client pouvait donc pousser jusqu'à 100 ko de
 * texte dans son nom, texte ensuite réaffiché dans le back-office vendeur et
 * dans l'admin.
 */
export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'Le nom ne peut pas dépasser 80 caractères.' })
  nom?: string;

  @IsOptional()
  @IsString()
  @Matches(/^(\+?242)?0?[456]\d{7}$/, {
    message: 'Numéro de téléphone congolais invalide (ex : 06 123 45 67)',
  })
  phone?: string;

  /**
   * WSEC-12 (audit du 28/11/2026) : toute URL passait. Un avatar pointé vers
   * un serveur tiers permet de pister l'adresse IP de quiconque l'affiche
   * (vendeur, admin) et d'y servir n'importe quel contenu. Les clients
   * n'envoient que des images déposées par `POST /upload/image` (Cloudinary)
   * ou la photo du compte Google.
   */
  @IsOptional()
  @IsUrl(
    {
      protocols: ['https'],
      require_protocol: true,
      host_whitelist: AVATAR_HOSTS,
    },
    { message: 'L\'image de profil doit être déposée depuis l\'application.' },
  )
  @MaxLength(500)
  imageUrl?: string;
}

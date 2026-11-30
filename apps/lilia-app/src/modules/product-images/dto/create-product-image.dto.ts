import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
} from 'class-validator';

export class CreateProductImageDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  productId: string;

  @ApiProperty()
  @IsUrl()
  url: string;

  /**
   * Accepté pour les applications installées qui l'envoient encore, puis
   * **ignoré** : le serveur le déduit de `url` (ADM-01, audit du 29/11/2026).
   */
  @ApiPropertyOptional({
    description: 'Ignoré — déduit de `url` par le serveur',
    deprecated: true,
  })
  @IsOptional()
  @IsString()
  publicId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  alt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isCover?: boolean;
}

import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateUserDto } from './update-user.dto';

/** WSEC-12 (audit du 28/11/2026) — l'avatar ne vient que des hôtes Lilia/Google. */
describe('UpdateUserDto.imageUrl', () => {
  const errorsFor = (imageUrl: string) =>
    validateSync(plainToInstance(UpdateUserDto, { imageUrl })).map(
      (e) => e.property,
    );

  it.each([
    'https://res.cloudinary.com/dun9ev7pw/image/upload/v1/lilia-food/users/a.jpg',
    'https://lh3.googleusercontent.com/a/ACg8ocJ=s96-c',
    'https://firebasestorage.googleapis.com/v0/b/bucket/o/a.jpg?alt=media',
  ])('accepte %s', (url) => {
    expect(errorsFor(url)).toEqual([]);
  });

  it.each([
    'https://tracker.example.com/pixel.gif',
    'http://res.cloudinary.com/dun9ev7pw/image/upload/a.jpg',
    'https://res.cloudinary.com.evil.com/a.jpg',
    'javascript:alert(1)',
  ])('refuse %s', (url) => {
    expect(errorsFor(url)).toEqual(['imageUrl']);
  });
});

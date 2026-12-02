const { safePublicId, uniquePublicId } = require('../utils/publicId');

describe('Cloudinary public_id', () => {
  it('drops a trailing space before the extension', () => {
    expect(safePublicId('ring .jpg')).toBe('ring');
  });
  it('replaces spaces and unsafe characters', () => {
    expect(safePublicId('CO RO 026 (1)/photo.jpeg')).toBe('photo');
    expect(safePublicId('Bague été #3 .png')).toBe('Bague_ete_3');
  });
  it('falls back when nothing usable is left', () => {
    expect(safePublicId('  .jpg')).toBe('image');
    expect(safePublicId(undefined)).toBe('image');
  });
  it('never ends with whitespace and is unique each time', () => {
    const a = uniquePublicId('x .jpg');
    const b = uniquePublicId('x .jpg');
    expect(a).toMatch(/^x-[a-z0-9]+$/);
    expect(a).not.toBe(b);
  });
});
